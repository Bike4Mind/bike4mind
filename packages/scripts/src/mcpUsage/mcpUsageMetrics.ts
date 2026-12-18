/**
 * The hosted MCP server's usage metrics, read from ApiKeyUsageLog (mcpTool, mcpOutcome, mcpErrorCause, mcpPage,
 * stamped by apps/client/pages/api/mcp/index.ts), Annotation and McpConfirmation. Read-only; report-mcp-usage.ts is
 * the CLI. Every pipeline is built by a pure function, so --print-query shows exactly what ran.
 */
import type { PipelineStage } from 'mongoose';
import { Annotation, ApiKeyUsageLog, McpConfirmationModel } from '@bike4mind/database';

/** The User-Agent client name smoke:mcp-release sends (`b4m-mcp/release-smoke/<ver>`); excluded by default. */
export const SMOKE_MCP_CLIENT = 'release-smoke';
/** Days after a comment within which the owner's republish counts as a response to it. */
export const REPUBLISH_WINDOW_DAYS = 7;

export interface MetricsWindow {
  from: Date;
  to: Date;
  /** mcpClient values whose keys are left out of every metric. */
  excludeMcpClients: string[];
}

const ERROR_OUTCOMES = ['tool_error', 'protocol_error'];
// Outcomes of a call the page's API let through. Org managers and full admins reach them on pages they do not own
// (mayManagePublication), so ownership itself comes from the page record, never from these rows.
const ADMITTED_OUTCOMES = ['ok', 'needs_confirmation'];
// tasks/get and tasks/cancel poll a job a tool started; they are not tool calls.
const NOT_TASK_POLL = { $not: { $regex: '^tasks/' } };
// An owner's approve is final even when the approved action then fails or is still running.
const APPROVED_STATUSES = ['approved', 'executing', 'failed'];

/**
 * Hosted MCP rows only: the /mcp route stamps mcpTool or mcpOutcome. The routes a tool dispatches log their own rows
 * with the mcp source too, so source alone over-counts (and cannot tell them from stdio `b4m mcp serve` traffic).
 */
const hostedRows = ({ from, to }: MetricsWindow, excludeKeyIds: string[]) => ({
  source: 'mcp',
  timestamp: { $gte: from, $lt: to },
  keyId: { $nin: excludeKeyIds },
});

const tool = { $ifNull: ['$mcpTool', '(refused before a tool ran)'] };
const day = { $dateToString: { format: '%Y-%m-%d', date: '$timestamp', timezone: 'UTC' } };

export function buildQueries(window: MetricsWindow, excludeKeyIds: string[]) {
  const rows = hostedRows(window, excludeKeyIds);
  const calls = {
    $match: {
      ...rows,
      mcpTool: NOT_TASK_POLL,
      $or: [{ mcpTool: { $exists: true } }, { mcpOutcome: { $exists: true } }],
    },
  };
  const toolRuns = { $match: { ...rows, mcpTool: { $exists: true, ...NOT_TASK_POLL } } };
  return {
    excludedKeys: {
      collection: 'apikeyusagelogs',
      pipeline: [
        { $match: { source: 'mcp', mcpClient: { $in: window.excludeMcpClients } } },
        { $group: { _id: '$keyId' } },
      ] satisfies PipelineStage[],
    },
    weeklyActiveUsers: {
      collection: 'apikeyusagelogs',
      pipeline: [
        toolRuns,
        {
          $group: {
            _id: { $dateTrunc: { date: '$timestamp', unit: 'week', startOfWeek: 'monday', timezone: 'UTC' } },
            users: { $addToSet: '$userId' },
          },
        },
        {
          $project: {
            _id: 0,
            week: { $dateToString: { format: '%Y-%m-%d', date: '$_id' } },
            users: { $size: '$users' },
          },
        },
        { $sort: { week: 1 } },
      ] satisfies PipelineStage[],
    },
    callsPerDayByTool: {
      collection: 'apikeyusagelogs',
      pipeline: [
        calls,
        { $group: { _id: { day, tool }, calls: { $sum: 1 } } },
        { $project: { _id: 0, day: '$_id.day', tool: '$_id.tool', calls: 1 } },
        { $sort: { day: 1, tool: 1 } },
      ] satisfies PipelineStage[],
    },
    errorsByToolAndCause: {
      collection: 'apikeyusagelogs',
      pipeline: [
        calls,
        {
          $group: {
            _id: { tool, cause: '$mcpErrorCause' },
            calls: { $sum: 1 },
            errors: { $sum: { $cond: [{ $in: ['$mcpOutcome', ERROR_OUTCOMES] }, 1, 0] } },
          },
        },
        { $project: { _id: 0, tool: '$_id.tool', cause: { $ifNull: ['$_id.cause', null] }, calls: 1, errors: 1 } },
        { $sort: { tool: 1, cause: 1 } },
      ] satisfies PipelineStage[],
    },
    p95LatencyByTool: {
      collection: 'apikeyusagelogs',
      pipeline: [
        toolRuns,
        { $group: { _id: '$mcpTool', calls: { $sum: 1 }, times: { $push: '$responseTime' } } },
        // Nearest-rank p95, as ApiKeyUsageLogRepository.platformEndpointUsage computes it ($sortArray: Mongo 5.2+).
        {
          $project: {
            _id: 0,
            tool: '$_id',
            calls: 1,
            p95Ms: {
              $arrayElemAt: [
                { $sortArray: { input: '$times', sortBy: 1 } },
                { $max: [0, { $subtract: [{ $ceil: { $multiply: [0.95, { $size: '$times' }] } }, 1] }] },
              ],
            },
          },
        },
        { $sort: { tool: 1 } },
      ] satisfies PipelineStage[],
    },
    confirmations: {
      collection: 'mcpconfirmations',
      pipeline: [
        {
          $match: {
            createdAt: { $gte: window.from, $lt: window.to },
            credentialKeyId: { $nin: excludeKeyIds },
          },
        },
        { $group: { _id: '$status', count: { $sum: 1 } } },
      ] satisfies PipelineStage[],
    },
    // A republish that asked for confirmation counts: the owner acted on the comment either way.
    republishes: {
      collection: 'apikeyusagelogs',
      pipeline: [
        {
          $match: {
            ...rows,
            mcpTool: 'publish_live_artifact',
            mcpPage: { $exists: true },
            mcpOutcome: { $in: ADMITTED_OUTCOMES },
            // A comment near the end of the window can still be answered up to REPUBLISH_WINDOW_DAYS later.
            timestamp: { $gte: window.from, $lt: addDays(window.to, REPUBLISH_WINDOW_DAYS) },
          },
        },
        { $project: { _id: 0, page: '$mcpPage', userId: 1, timestamp: 1 } },
      ] satisfies PipelineStage[],
    },
    // Pages their owner (PublishedArtifact.ownerId) worked on through MCP before the window ends, not just inside it:
    // a page published before `from` whose comments go unanswered still counts. Bounded only by the log's 90-day TTL.
    mcpPages: {
      collection: 'apikeyusagelogs',
      pipeline: [
        {
          $match: {
            ...rows,
            timestamp: { $lt: window.to },
            mcpPage: { $exists: true },
            mcpOutcome: { $in: ADMITTED_OUTCOMES },
          },
        },
        { $group: { _id: { page: '$mcpPage', user: '$userId' } } },
        {
          $lookup: {
            from: 'published_artifacts',
            localField: '_id.page',
            foreignField: 'publicId',
            pipeline: [{ $project: { _id: 0, ownerId: 1 } }],
            as: 'record',
          },
        },
        { $match: { $expr: { $eq: ['$_id.user', { $first: '$record.ownerId' }] } } },
        { $project: { _id: 0, page: '$_id.page', owner: '$_id.user' } },
      ] satisfies PipelineStage[],
    },
    comments: (pages: string[]) => ({
      collection: 'annotations',
      pipeline: [
        {
          $match: {
            publicId: { $in: pages },
            kind: 'comment',
            // Thread roots only: a reply continues a comment the owner may already have answered.
            threadRootId: null,
            deletedAt: null,
            createdAt: { $gte: window.from, $lt: window.to },
          },
        },
        { $project: { _id: 0, page: '$publicId', authorId: 1, createdAt: 1 } },
      ] satisfies PipelineStage[],
    }),
  };
}

function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * 24 * 60 * 60 * 1000);
}

export interface ToolErrors {
  tool: string;
  calls: number;
  errors: number;
  errorRate: number;
  missingScopeErrors: number;
  missingScopeRate: number;
  byCause: Record<string, number>;
}

/** Rolls the {tool, cause} groups into one row per tool, with missing-scope errors split out. */
export function rollUpErrors(rows: { tool: string; cause: string | null; calls: number; errors: number }[]) {
  const byTool = new Map<string, ToolErrors>();
  for (const row of rows) {
    const entry = byTool.get(row.tool) ?? {
      tool: row.tool,
      calls: 0,
      errors: 0,
      errorRate: 0,
      missingScopeErrors: 0,
      missingScopeRate: 0,
      byCause: {},
    };
    entry.calls += row.calls;
    entry.errors += row.errors;
    if (row.errors > 0 && row.cause) entry.byCause[row.cause] = (entry.byCause[row.cause] ?? 0) + row.errors;
    if (row.cause === 'missing_scope') entry.missingScopeErrors += row.errors;
    byTool.set(row.tool, entry);
  }
  return [...byTool.values()].map(e => ({
    ...e,
    errorRate: e.calls ? e.errors / e.calls : 0,
    missingScopeRate: e.calls ? e.missingScopeErrors / e.calls : 0,
  }));
}

export function confirmationRates(rows: { _id: string; count: number }[]) {
  const count = (statuses: string[]) => rows.filter(r => statuses.includes(r._id)).reduce((n, r) => n + r.count, 0);
  const approved = count(APPROVED_STATUSES);
  const declined = count(['declined']);
  const decided = approved + declined;
  return {
    approved,
    declined,
    expired: count(['expired']),
    withdrawn: count(['withdrawn']),
    pending: count(['pending']),
    approveRate: decided ? approved / decided : 0,
    declineRate: decided ? declined / decided : 0,
  };
}

/**
 * Of the comments (thread roots) other people left on pages their owner works on through hosted MCP, the share the
 * owner answered with a publish_live_artifact on that page within REPUBLISH_WINDOW_DAYS. A manager's or admin's call on
 * someone else's page neither makes them an owner nor answers a comment. A comment whose answer window is still
 * open at `now` is left out of the rate and counted in `notYetDue`.
 */
export function republishAfterComment(
  pages: { page: string; owner: string }[],
  comments: { page: string; authorId: string; createdAt: Date }[],
  republishes: { page: string; userId: string; timestamp: Date }[],
  now: Date
) {
  const owners = new Map<string, Set<string>>();
  for (const { page, owner } of pages) owners.set(page, (owners.get(page) ?? new Set()).add(owner));
  let commentsCounted = 0;
  let followedByRepublish = 0;
  let notYetDue = 0;
  for (const c of comments) {
    const pageOwners = owners.get(c.page);
    if (!pageOwners || pageOwners.has(c.authorId)) continue;
    const deadline = addDays(c.createdAt, REPUBLISH_WINDOW_DAYS);
    if (deadline > now) {
      notYetDue++;
      continue;
    }
    commentsCounted++;
    const answered = republishes.some(
      r => r.page === c.page && pageOwners.has(r.userId) && r.timestamp > c.createdAt && r.timestamp <= deadline
    );
    if (answered) followedByRepublish++;
  }
  return {
    comments: commentsCounted,
    followedByRepublish,
    rate: commentsCounted ? followedByRepublish / commentsCounted : 0,
    notYetDue,
  };
}

/** Marks a week the window covers only part of, so a short first or last week is not read as a drop in users. */
export function flagPartialWeeks(
  weeks: { week: string; users: number }[],
  { from, to }: Pick<MetricsWindow, 'from' | 'to'>
) {
  return weeks.map(w => {
    const start = new Date(`${w.week}T00:00:00Z`);
    return { ...w, partial: start < from || addDays(start, 7) > to };
  });
}

export async function collectMcpUsage(window: MetricsWindow, now = new Date()) {
  const usage = <T>(pipeline: PipelineStage[]) => ApiKeyUsageLog.aggregate<T>(pipeline).option({ maxTimeMS: 60_000 });
  const excludeKeyIds = window.excludeMcpClients.length
    ? (await usage<{ _id: string }>(buildQueries(window, []).excludedKeys.pipeline)).map(r => r._id)
    : [];
  const q = buildQueries(window, excludeKeyIds);

  const [weekly, perDay, errors, latency, confirmations, pages, republishes] = await Promise.all([
    usage<{ week: string; users: number }>(q.weeklyActiveUsers.pipeline),
    usage<{ day: string; tool: string; calls: number }>(q.callsPerDayByTool.pipeline),
    usage<{ tool: string; cause: string | null; calls: number; errors: number }>(q.errorsByToolAndCause.pipeline),
    usage<{ tool: string; calls: number; p95Ms: number }>(q.p95LatencyByTool.pipeline),
    McpConfirmationModel.aggregate<{ _id: string; count: number }>(q.confirmations.pipeline),
    usage<{ page: string; owner: string }>(q.mcpPages.pipeline),
    usage<{ page: string; userId: string; timestamp: Date }>(q.republishes.pipeline),
  ]);
  const comments = pages.length
    ? await Annotation.aggregate<{ page: string; authorId: string; createdAt: Date }>(
        q.comments([...new Set(pages.map(p => p.page))]).pipeline
      )
    : [];

  return {
    window: { from: window.from.toISOString(), to: window.to.toISOString() },
    excludedKeys: excludeKeyIds.length,
    weeklyActiveUsers: flagPartialWeeks(weekly, window),
    callsPerDayByTool: perDay,
    republishAfterComment: republishAfterComment(pages, comments, republishes, now),
    confirmations: confirmationRates(confirmations),
    errorsByTool: rollUpErrors(errors),
    p95LatencyByTool: latency,
  };
}

export type McpUsageReport = Awaited<ReturnType<typeof collectMcpUsage>>;
