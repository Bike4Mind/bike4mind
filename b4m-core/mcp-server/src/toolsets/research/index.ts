import {
  DATA_LAKE_PROPOSAL_STATUSES,
  RESEARCH_CONFIG_NAME_MAX_CHARS,
  RESEARCH_CONFIG_QUERY_MAX_CHARS,
} from '@bike4mind/common';
import { z } from 'zod';
import { WAIT_BUDGET_SECONDS } from '../../context';
import { isObjectId, objectIdSchema } from '../../ids';
import { researchRunId, researchRunJob } from '../../jobs/researchRun';
import { budgetSeconds, pollJobs } from '../../jobs/tools';
import { inlineBudgetMs, settleInline, startRefusal } from '../../refusal';
import { CURSOR_HINT, envelope, fail, ok, paginationInput, UNTRUSTED_NOTE } from '../../results';
import { defineTool } from '../../tool';
import { nextCursor } from '../http';
import {
  configId,
  HISTORY_NOTE,
  lakeId,
  leverInput,
  ON_USER_REQUEST,
  proposalSchema,
  READ,
  READ_ALSO,
  researchFailure,
  runSchema,
  toConfig,
  toProposal,
  toRun,
  unusableDomain,
  WRITE,
} from './shared';

const reads = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const configSchema = z.record(z.string(), z.unknown());
const page = <T extends z.ZodTypeAny>(key: string, item: T) =>
  envelope(z.object({ [key]: z.array(item), next_cursor: z.string().nullable() }));
type Body = { data?: Record<string, unknown>[]; next_cursor?: unknown };
const data = (json: unknown) => ((json ?? {}) as { data?: Record<string, unknown> }).data ?? {};

const LOOP =
  'Loop: create_research_config, run_research, read the run totals and largest_drop, change one setting with ' +
  'update_research_config, run again, then review proposals with list_research_proposals.';

export const listResearchConfigs = defineTool({
  name: 'list_research_configs',
  title: 'List research configs',
  description:
    "Lists a data lake's saved research configs, newest first, with their settings, cadence and schedule_paused. " +
    `Paginated. ${LOOP} ${UNTRUSTED_NOTE}`,
  toolset: 'research',
  scope: READ,
  alsoScopes: READ_ALSO,
  annotations: reads,
  inputSchema: { lake_id: lakeId, ...paginationInput },
  outputSchema: page('configs', configSchema),
  async handler({ lake_id, limit, cursor }, ctx) {
    const res = await ctx.transport.call('listDataLakeResearchConfigs', {
      params: { id: lake_id },
      query: { limit, cursor },
    });
    if (res.status === 422) return fail(CURSOR_HINT);
    if (res.status !== 200) return fail(researchFailure(res, 'Listing research configs', READ));
    const body = (res.json ?? {}) as Body;
    return ok({ configs: (body.data ?? []).map(toConfig), next_cursor: nextCursor(body) });
  },
});

const configBody = {
  name: z.string().trim().min(1).max(RESEARCH_CONFIG_NAME_MAX_CHARS),
  query: z.string().trim().min(1).max(RESEARCH_CONFIG_QUERY_MAX_CHARS).describe('What each run researches.'),
};

type Levers = { trusted_domains?: string[]; review_domains?: string[]; blocked_domains?: string[] };
const badDomain = (a: Levers) => {
  const bad = unusableDomain([a.trusted_domains, a.review_domains, a.blocked_domains]);
  return bad === null ? null : fail(`"${bad}" is not a usable domain. Nothing was changed.`);
};

export const createResearchConfig = defineTool({
  name: 'create_research_config',
  title: 'Create a research config',
  description:
    'Saves what a lake researches: a query plus the rules for what a run proposes. Nothing a run finds enters the ' +
    'lake directly unless auto_admit_trusted admits it, which this key cannot turn on; the rest become proposals for ' +
    'a person. ' +
    `${HISTORY_NOTE} ${ON_USER_REQUEST} ${UNTRUSTED_NOTE}`,
  toolset: 'research',
  scope: WRITE,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  inputSchema: { lake_id: lakeId, ...configBody, ...leverInput },
  outputSchema: envelope(configSchema),
  async handler({ lake_id, ...body }, ctx) {
    const refused = badDomain(body);
    if (refused) return refused;
    const res = await ctx.transport.call('createDataLakeResearchConfig', { params: { id: lake_id }, body });
    if (res.status !== 201 && res.status !== 200)
      return fail(researchFailure(res, 'Creating the research config', WRITE));
    return ok(toConfig(data(res.json)));
  },
});

export const updateResearchConfig = defineTool({
  name: 'update_research_config',
  title: 'Update a research config',
  description:
    'Changes a saved config; omitted fields stay as they are. Send only schedule_paused to pause or resume its ' +
    "schedule. Runs already started keep their settings. A run's largest_drop names the setting to change when it " +
    `drops most hits. Trust-widening changes apply at once. ${HISTORY_NOTE} ${ON_USER_REQUEST} ${UNTRUSTED_NOTE}`,
  toolset: 'research',
  scope: WRITE,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: {
    lake_id: lakeId,
    config_id: configId,
    name: configBody.name.optional(),
    query: configBody.query.optional(),
    ...leverInput,
  },
  outputSchema: envelope(configSchema),
  async handler({ lake_id, config_id, ...body }, ctx) {
    if (Object.values(body).every(v => v === undefined)) return fail('Nothing to change: pass at least one setting.');
    const refused = badDomain(body);
    if (refused) return refused;
    const res = await ctx.transport.call('updateDataLakeResearchConfig', {
      params: { id: lake_id, config_id },
      body,
    });
    if (res.status !== 200) return fail(researchFailure(res, 'Updating the research config', WRITE));
    return ok(toConfig(data(res.json)));
  },
});

export const moveResearchSite = defineTool({
  name: 'move_research_site',
  title: 'Move a research site',
  description:
    "Puts one site on a config's trusted (Always use), review (Ask me) or blocked (Never use) list, or on none; it " +
    'leaves whichever list held it. Refused when the list is full, a blocked entry already covers the site, or the ' +
    'config auto-admits and the move is to any list but blocked. ' +
    `${HISTORY_NOTE} ${ON_USER_REQUEST} ${UNTRUSTED_NOTE}`,
  toolset: 'research',
  scope: WRITE,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: {
    lake_id: lakeId,
    config_id: configId,
    domain: z.string().min(1).max(2048).describe('The site, e.g. example.com; a full address is reduced to its host.'),
    list: z.enum(['trusted', 'review', 'blocked', 'none']),
  },
  outputSchema: envelope(configSchema),
  async handler({ lake_id, config_id, domain, list }, ctx) {
    if (unusableDomain([[domain]]) !== null) return fail(`"${domain}" is not a usable domain. Nothing was changed.`);
    const res = await ctx.transport.call('moveDataLakeResearchSite', {
      params: { id: lake_id, config_id },
      body: { domain, list },
    });
    if (res.status !== 200) return fail(researchFailure(res, 'Moving the site', WRITE));
    return ok(toConfig(data(res.json)));
  },
});

export const deleteResearchConfig = defineTool({
  name: 'delete_research_config',
  title: 'Delete a research config',
  description:
    'Deletes a saved config and stops its schedule. Runs and proposals it produced are kept. ' +
    `${HISTORY_NOTE} ${ON_USER_REQUEST}`,
  toolset: 'research',
  scope: WRITE,
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  inputSchema: { lake_id: lakeId, config_id: configId },
  outputSchema: envelope(z.object({ lake_id: z.string(), config_id: z.string(), deleted: z.boolean() })),
  async handler({ lake_id, config_id }, ctx) {
    const res = await ctx.transport.call('deleteDataLakeResearchConfig', { params: { id: lake_id, config_id } });
    if (res.status !== 204 && res.status !== 200)
      return fail(researchFailure(res, 'Deleting the research config', WRITE));
    return ok({ lake_id, config_id, deleted: true });
  },
});

export const runResearch = defineTool({
  name: 'run_research',
  title: 'Run research',
  description:
    "Starts a run of a saved config, paid from the lake owner's credits (or their organization's pool). A lake runs " +
    'one at a time; a daily cap, paused spending or too few credits refuse it. Waits up to wait_seconds, then ' +
    'returns a job for wait_for_job. A run cannot be stopped; cost_ceiling_micro_usd caps its spend.',
  toolset: 'research',
  scope: WRITE,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  inputSchema: {
    lake_id: lakeId,
    config_id: configId,
    wait_seconds: z.number().int().min(0).max(WAIT_BUDGET_SECONDS.stdio).default(20),
  },
  outputSchema: envelope(runSchema),
  async handler({ lake_id, config_id, wait_seconds }, ctx) {
    const startedAt = Date.now();
    const res = await ctx.transport.call('startDataLakeResearchRun', {
      params: { id: lake_id },
      body: { config_id },
    });
    if (res.status === 404 || res.status === 409) return fail(researchFailure(res, 'Starting the run', WRITE));
    if (res.status !== 202 && res.status !== 200) return startRefusal(res, ctx, 'start the research run');
    const run = data(res.json);
    if (!isObjectId(run.id)) return fail('The run was queued but its id was not returned. Try again shortly.');
    const job = researchRunId(lake_id, run.id);
    const [status] = await pollJobs(
      [{ kind: researchRunJob, id: job }],
      inlineBudgetMs(budgetSeconds(wait_seconds, ctx), startedAt),
      ctx
    );
    return settleInline(`research_run:${job}`, status, toRun(run, false));
  },
});

export const getResearchRun = defineTool({
  name: 'get_research_run',
  title: 'Get a research run',
  description:
    'Returns one run: status, stop_reason, spend, the settings it ran with (levers) and totals of what each hit ' +
    `became. largest_drop names the biggest dropped bucket, why, and the setting that changes it. ${UNTRUSTED_NOTE}`,
  toolset: 'research',
  scope: READ,
  alsoScopes: READ_ALSO,
  annotations: reads,
  inputSchema: {
    lake_id: lakeId,
    run_id: objectIdSchema.describe('A run id from run_research or list_research_runs.'),
  },
  outputSchema: envelope(runSchema),
  async handler({ lake_id, run_id }, ctx) {
    const res = await ctx.transport.call('getDataLakeResearchRun', { params: { id: lake_id, run_id } });
    if (res.status !== 200) return fail(researchFailure(res, 'Reading the run', READ));
    return ok(toRun(data(res.json), true));
  },
});

export const listResearchRuns = defineTool({
  name: 'list_research_runs',
  title: 'List research runs',
  description:
    "Lists a lake's research runs, newest first, with status, stop_reason, spend, totals and largest_drop. " +
    'get_research_run shows the settings a run used. Paginated.',
  toolset: 'research',
  scope: READ,
  alsoScopes: READ_ALSO,
  annotations: reads,
  inputSchema: { lake_id: lakeId, ...paginationInput },
  outputSchema: page('runs', runSchema),
  async handler({ lake_id, limit, cursor }, ctx) {
    const res = await ctx.transport.call('listDataLakeResearchRuns', {
      params: { id: lake_id },
      query: { limit, cursor },
    });
    if (res.status === 422) return fail(CURSOR_HINT);
    if (res.status !== 200) return fail(researchFailure(res, 'Listing runs', READ));
    const body = (res.json ?? {}) as Body;
    return ok({ runs: (body.data ?? []).map(r => toRun(r, false)), next_cursor: nextCursor(body) });
  },
});

export const listResearchProposals = defineTool({
  name: 'list_research_proposals',
  title: 'List research proposals',
  description:
    'Lists the sources research proposed for a lake, newest first; status pending is the review queue. Decide them ' +
    `with decide_research_proposal. Paginated. ${UNTRUSTED_NOTE}`,
  toolset: 'research',
  scope: READ,
  alsoScopes: READ_ALSO,
  annotations: reads,
  inputSchema: { lake_id: lakeId, status: z.enum(DATA_LAKE_PROPOSAL_STATUSES).optional(), ...paginationInput },
  outputSchema: page('proposals', proposalSchema),
  async handler({ lake_id, status, limit, cursor }, ctx) {
    const res = await ctx.transport.call('listDataLakeProposals', {
      params: { id: lake_id },
      query: { status, limit, cursor },
    });
    if (res.status === 422) return fail(CURSOR_HINT);
    if (res.status !== 200) return fail(researchFailure(res, 'Listing proposals', READ));
    const body = (res.json ?? {}) as Body;
    return ok({ proposals: (body.data ?? []).map(toProposal), next_cursor: nextCursor(body) });
  },
});

export const decideResearchProposal = defineTool({
  name: 'decide_research_proposal',
  title: 'Decide a research proposal',
  description:
    'approve admits a pending proposal into the lake as a file; decline rejects it (optional reason); restore ' +
    'returns a declined one to pending. An MCP key cannot approve (it adds a file to the lake outside add_to_lake): ' +
    `the user approves in the app. ${HISTORY_NOTE} Decide only what the user asked for. ${UNTRUSTED_NOTE}`,
  toolset: 'research',
  scope: WRITE,
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  inputSchema: {
    lake_id: lakeId,
    proposal_id: objectIdSchema.describe('A proposal id from list_research_proposals.'),
    decision: z.enum(['approve', 'decline', 'restore']),
    reason: z.string().trim().max(500).optional().describe('Recorded with a decline.'),
  },
  outputSchema: envelope(
    z.object({
      proposal: proposalSchema,
      file: z.object({ id: z.string(), untrusted_file_name: z.string() }).nullable(),
    })
  ),
  async handler({ lake_id, proposal_id, decision, reason }, ctx) {
    const res = await ctx.transport.call('decideDataLakeProposal', {
      params: { id: lake_id, proposal_id },
      body: { decision, ...(reason ? { reason } : {}) },
    });
    if (res.status !== 200) return fail(researchFailure(res, 'Deciding the proposal', WRITE));
    const body = (res.json ?? {}) as { data?: Record<string, unknown>; file?: { id?: unknown; file_name?: unknown } };
    const file = body.file
      ? { id: String(body.file.id ?? ''), untrusted_file_name: String(body.file.file_name ?? '') }
      : null;
    return ok({ proposal: toProposal(body.data ?? {}), file });
  },
});

export const getLakeConfigHistory = defineTool({
  name: 'get_lake_config_history',
  title: 'Get lake config history',
  description:
    "Reads the newest changes to a lake's configuration: who made each and which settings changed (text settings " +
    'show their size, not their text). File add and remove rows come with include_files. truncated says when it is ' +
    `a window. Rows with undoable true can be undone once with undo_lake_change. ${UNTRUSTED_NOTE}`,
  toolset: 'research',
  scope: READ,
  alsoScopes: READ_ALSO,
  annotations: reads,
  inputSchema: {
    lake_id: lakeId,
    limit: z.number().int().min(1).max(500).default(50).describe('Newest config changes to return.'),
    include_files: z.boolean().default(false),
  },
  outputSchema: envelope(z.object({ untrusted_entries: z.array(z.unknown()), truncated: z.boolean() })),
  async handler({ lake_id, limit, include_files }, ctx) {
    const res = await ctx.transport.call('getDataLakeConfigHistory', {
      params: { id: lake_id },
      query: { limit, ...(include_files ? { include: 'files' } : {}) },
    });
    if (res.status !== 200) return fail(researchFailure(res, 'Reading the history', READ));
    const history = data(res.json);
    return ok({
      untrusted_entries: Array.isArray(history.entries) ? history.entries : [],
      truncated: history.truncated === true,
    });
  },
});

export const undoLakeChange = defineTool({
  name: 'undo_lake_change',
  title: 'Undo a lake change',
  description:
    'Undoes one History row (event_id from get_lake_config_history, undoable true): a setting change, a config ' +
    'create or delete, a proposal decision, or a file add or remove. Refused when a later change touched the same ' +
    'item. An MCP key cannot undo a file removal, and on a config that auto-admits its undo may only rename, ' +
    'pause or remove the config or turn auto-admit off. The undo is recorded. ' +
    `${ON_USER_REQUEST} ${UNTRUSTED_NOTE}`,
  toolset: 'research',
  scope: WRITE,
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  inputSchema: { lake_id: lakeId, event_id: objectIdSchema.describe('event_id from get_lake_config_history.') },
  outputSchema: envelope(z.object({ untrusted_entry: z.unknown(), notes: z.array(z.string()) })),
  async handler({ lake_id, event_id }, ctx) {
    const res = await ctx.transport.call('undoDataLakeConfigChange', { params: { id: lake_id, event_id } });
    if (res.status !== 200) return fail(researchFailure(res, 'Undoing the change', WRITE));
    const body = (res.json ?? {}) as { data?: unknown; notes?: unknown };
    const notes = Array.isArray(body.notes) ? body.notes.filter((n): n is string => typeof n === 'string') : [];
    return ok({ untrusted_entry: body.data ?? null, notes });
  },
});

export const researchTools = [
  listResearchConfigs,
  createResearchConfig,
  updateResearchConfig,
  moveResearchSite,
  deleteResearchConfig,
  runResearch,
  getResearchRun,
  listResearchRuns,
  listResearchProposals,
  decideResearchProposal,
  getLakeConfigHistory,
  undoLakeChange,
];
