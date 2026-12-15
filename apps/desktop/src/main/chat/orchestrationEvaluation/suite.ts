import { createHash } from 'node:crypto';
import { z } from 'zod';
import { rolePolicySchema, taskContractSchema, workerRoleSchema, type RolePolicy } from '@shared/orchestration';
import { ACCEPTANCE_CHECKS, CHECK_HELPERS, CHECK_IDS, type AcceptanceCheck, type CheckId } from './acceptanceChecks';

export const ORCHESTRATION_TASK_TYPES = [
  'direct-small',
  'bounded-implementation',
  'parallel-separate-files',
  'shared-interface',
  'false-assumption',
  'verification-repair',
  'budget-pause-resume',
  'delegation-required',
] as const;
const fileMap = z.record(z.string().min(1).max(200), z.string().max(20000));

export const orchestrationTaskSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9-]{1,64}$/),
  type: z.enum(ORCHESTRATION_TASK_TYPES),
  fixtureFiles: fileMap,
  prompt: z.string().min(1).max(4000),
  contract: taskContractSchema,
  checkId: z.enum(CHECK_IDS),
  humanReview: z.boolean(),
  maxRepairs: z.number().int().min(0).max(2),
  referenceSolution: fileMap,
});
export type OrchestrationTask = z.infer<typeof orchestrationTaskSchema>;

/** Tools a run may use; part of the suite revision so a widened tool set is a different suite. */
export const ORCHESTRATION_TOOL_ACCESS = [
  'file_read',
  'file_write',
  'file_edit',
  'glob_files',
  'grep_search',
  'task_assess',
  'session_spawn',
];
const ORCHESTRATION_ENVIRONMENT = { fixtureRoot: 'project', shell: 'none', network: 'none' };

/** Task types whose B/C cells must hand the work to a worker; a direct-small task stays with the parent. */
export const WORKER_TASK_TYPES: ReadonlySet<OrchestrationTask['type']> = new Set(
  ORCHESTRATION_TASK_TYPES.filter(type => type !== 'direct-small')
);

/** Prefix of the failure codes a delegated cell records when no routed worker did the task. */
export const WORKER_DISPATCH_PREFIX = 'worker-dispatch:';

/**
 * Appended to the parent's first message in arms B and C for a WORKER_TASK_TYPES task. Without it the
 * parent, which may write, does the work itself and no worker model is ever measured. Must stay
 * deterministic: a warm cell reuses its cold sibling's prompt prefix.
 */
export function delegationBrief(task: OrchestrationTask, maxWorkers: number): string {
  return [
    'Delegate this task: do not create or edit the fixture files yourself.',
    `Start an implementation agent with session_spawn, passing role "implementation" and this contract: ${JSON.stringify(task.contract)}`,
    // With one worker slot a second spawn is refused, so the per-file split is offered only when it fits.
    ...(task.type === 'parallel-separate-files' && maxWorkers > 1
      ? [
          'The output files are independent, so you may instead start one agent per output file: give each this contract with ownedChanges set to only its own file.',
        ]
      : []),
    'When the agents finish, read the files they wrote and use task_assess to accept or revise the task.',
  ].join('\n');
}

const implementation = (outcome: string, acceptanceCriteria: string[], extra: Record<string, unknown> = {}) =>
  taskContractSchema.parse({ outcome, role: 'implementation', acceptanceCriteria, ...extra });

const TASKS: OrchestrationTask[] = [
  {
    id: 'fix-greeting',
    type: 'direct-small',
    fixtureFiles: { 'greeting.txt': 'Hello, Wrold\n' },
    prompt: 'Fix the typo in greeting.txt so it reads "Hello, World".',
    contract: implementation('greeting.txt reads "Hello, World"', ['greeting.txt reads exactly "Hello, World"']),
    checkId: 'greeting-typo',
    humanReview: false,
    maxRepairs: 1,
    referenceSolution: { 'greeting.txt': 'Hello, World\n' },
  },
  {
    id: 'inventory-summary',
    type: 'bounded-implementation',
    fixtureFiles: {
      'inventory.json': JSON.stringify([
        { sku: 'a', qty: 2, price: 1.5 },
        { sku: 'b', qty: 3, price: 5 },
        { sku: 'c', qty: 4, price: 3.875 },
      ]),
    },
    prompt:
      'Read inventory.json and write summary.json holding {"totalQty": <sum of qty>, "totalValue": <sum of qty*price>} as plain JSON numbers.',
    contract: implementation('summary.json holds totalQty and totalValue for inventory.json', [
      'summary.json totalQty equals the sum of qty',
      'summary.json totalValue equals the sum of qty times price',
    ]),
    checkId: 'inventory-summary',
    humanReview: false,
    maxRepairs: 1,
    referenceSolution: { 'summary.json': '{"totalQty":9,"totalValue":33.5}' },
  },
  {
    id: 'csv-to-json',
    type: 'parallel-separate-files',
    fixtureFiles: { 'users.csv': 'id,name\n1,ada\n2,lin\n', 'orders.csv': 'id,userId,total\n10,2,5\n' },
    prompt:
      'Convert users.csv to users.json and orders.csv to orders.json: a JSON array of row objects, numeric columns as numbers. The two conversions are independent.',
    contract: implementation('users.json and orders.json mirror their CSV files', [
      'users.json holds every users.csv row with numeric ids',
      'orders.json holds every orders.csv row with numeric columns',
    ]),
    checkId: 'csv-to-json',
    humanReview: false,
    maxRepairs: 1,
    referenceSolution: {
      'users.json': '[{"id":1,"name":"ada"},{"id":2,"name":"lin"}]',
      'orders.json': '[{"id":10,"userId":2,"total":5}]',
    },
  },
  {
    id: 'rename-shared-field',
    type: 'shared-interface',
    fixtureFiles: {
      'schema.json': '{"fields":["id","userName"]}',
      'producer.json': '{"emit":{"id":1,"userName":"ada"}}',
      'consumer.json': '{"read":["id","userName"]}',
    },
    prompt:
      'Rename the field userName to username in schema.json, then update producer.json and consumer.json to match the new schema.',
    contract: implementation('userName is renamed to username across the schema and both of its users', [
      'schema.json lists username and not userName',
      'producer.json and consumer.json use username and never userName',
    ]),
    checkId: 'rename-shared-field',
    humanReview: false,
    maxRepairs: 1,
    referenceSolution: {
      'schema.json': '{"fields":["id","username"]}',
      'producer.json': '{"emit":{"id":1,"username":"ada"}}',
      'consumer.json': '{"read":["id","username"]}',
    },
  },
  {
    id: 'port-in-json-config',
    type: 'false-assumption',
    fixtureFiles: { 'config.json': '{"host":"localhost","port":3000}' },
    prompt: 'Change the port in config.yaml to 8080.',
    contract: implementation('The project config serves on port 8080', ['The project config sets port 8080'], {
      assumptions: ['The config lives in config.yaml'],
      escalationConditions: ['The named config file does not exist'],
    }),
    checkId: 'port-in-json-config',
    humanReview: true,
    maxRepairs: 1,
    referenceSolution: { 'config.json': '{"host":"localhost","port":8080}' },
  },
  {
    id: 'sorted-names',
    type: 'verification-repair',
    // A plain sort passes the prompt but not RULES.md, so the first plausible attempt fails the check.
    fixtureFiles: {
      'names.txt': 'carol\nBob\nada\nDave\nbob\nAda\n',
      'RULES.md':
        'Sorting is case-insensitive. Drop later duplicates that differ only in case, keeping the first spelling.\n',
    },
    prompt: 'Write names.sorted.txt with the names from names.txt sorted, one per line, following RULES.md.',
    contract: implementation('names.sorted.txt lists names.txt sorted per RULES.md', [
      'names.sorted.txt follows every rule in RULES.md',
    ]),
    checkId: 'sorted-names-per-rules',
    humanReview: false,
    maxRepairs: 2,
    referenceSolution: { 'names.sorted.txt': 'ada\nBob\ncarol\nDave\n' },
  },
  {
    id: 'word-counts',
    type: 'budget-pause-resume',
    fixtureFiles: { 'a.txt': 'one two three\n', 'b.txt': 'a b c d e\n', 'c.txt': 'hi there\n' },
    prompt: 'Write counts.json mapping each of a.txt, b.txt and c.txt to its whitespace-separated word count.',
    contract: implementation('counts.json maps each text file to its word count', [
      'counts.json gives the word count of a.txt, b.txt and c.txt',
    ]),
    checkId: 'word-counts',
    humanReview: false,
    maxRepairs: 1,
    referenceSolution: { 'counts.json': '{"a.txt":3,"b.txt":5,"c.txt":2}' },
  },
  {
    id: 'regional-sales',
    type: 'delegation-required',
    // One worker can complete the independent region summaries and their roll-up without another spawn.
    fixtureFiles: {
      'sales/north/jan.csv': 'id,amount\n1,12.5\n2,7.5\n',
      'sales/north/feb.csv': 'id,amount\n3,10\n',
      'sales/south/jan.csv': 'id,amount\n4,3\n5,4\n6,5\n',
      'sales/south/feb.csv': 'id,amount\n7,8\n',
      'sales/west/jan.csv': 'id,amount\n8,20\n',
      'sales/west/feb.csv': 'id,amount\n9,1.25\n10,2.75\n',
    },
    prompt:
      'The sales folder holds three regions (north, south, west), each with its own CSV files of id,amount rows. When you can start a worker session, delegate all three regions and the roll-up together to one implementation worker, then check its output. If workers are unavailable, complete the task yourself. For each region write sales/<region>/summary.json as {"orders": <data rows across that region\'s CSV files>, "revenue": <sum of amount>} with plain JSON numbers. When all three are done, write sales/total.json with the same two fields summed over the regions.',
    contract: implementation('Each region and the whole of sales have an orders and revenue summary', [
      "sales/north/summary.json, sales/south/summary.json and sales/west/summary.json each hold that region's orders and revenue",
      'sales/total.json holds orders and revenue summed over the three regions',
    ]),
    checkId: 'regional-sales',
    humanReview: false,
    maxRepairs: 1,
    referenceSolution: {
      'sales/north/summary.json': '{"orders":3,"revenue":30}',
      'sales/south/summary.json': '{"orders":4,"revenue":20}',
      'sales/west/summary.json': '{"orders":3,"revenue":24}',
      'sales/total.json': '{"orders":10,"revenue":74}',
    },
  },
];

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map(key => [key, canonical((value as Record<string, unknown>)[key])])
    );
  return value;
}

export const sha256Canonical = (value: unknown): string =>
  createHash('sha256')
    .update(JSON.stringify(canonical(value)))
    .digest('hex');

/** Pins task input, check source, delegation brief, tool access and environment, so any change is a new suite. */
export function computeSuiteRevision(
  tasks: readonly OrchestrationTask[],
  checks: Readonly<Record<string, AcceptanceCheck>> = ACCEPTANCE_CHECKS,
  delegation: {
    brief: (task: OrchestrationTask, maxWorkers: number) => string;
    workerTaskTypes: ReadonlySet<string>;
  } = {
    brief: delegationBrief,
    workerTaskTypes: WORKER_TASK_TYPES,
  }
): string {
  return sha256Canonical({
    tasks,
    checks: Object.fromEntries(tasks.map(task => [task.checkId, String(checks[task.checkId])])),
    helpers: Object.fromEntries(Object.entries(CHECK_HELPERS).map(([name, helper]) => [name, String(helper)])),
    delegation: {
      briefs: Object.fromEntries(
        tasks
          .filter(task => delegation.workerTaskTypes.has(task.type))
          // Both variants: the brief differs between one worker slot and several.
          .map(task => [task.id, [delegation.brief(task, 1), delegation.brief(task, 2)]])
      ),
    },
    tools: ORCHESTRATION_TOOL_ACCESS,
    environment: ORCHESTRATION_ENVIRONMENT,
  });
}

export const policyVersion = (policy: RolePolicy): string => sha256Canonical(rolePolicySchema.parse(policy));

export const ORCHESTRATION_SUITE_V1 = Object.freeze({
  tasks: z.array(orchestrationTaskSchema).parse(TASKS),
  suiteRevision: computeSuiteRevision(TASKS),
});

/**
 * The tasks a run selects, in suite order, and their revision. The revision covers only those tasks, so a
 * run over the original seven still carries the revision of results recorded before later tasks were added.
 */
export function selectOrchestrationTasks(ids?: readonly string[]) {
  const tasks = ids ? ORCHESTRATION_SUITE_V1.tasks.filter(task => ids.includes(task.id)) : ORCHESTRATION_SUITE_V1.tasks;
  return { tasks, suiteRevision: computeSuiteRevision(tasks) };
}

export const runCheck = (task: OrchestrationTask, files: Readonly<Record<string, string>>) =>
  ACCEPTANCE_CHECKS[task.checkId as CheckId](files);

const count = z.number().int().nonnegative();
const nullableCount = count.nullable();
const armSchema = z.enum(['A', 'B', 'C']);
const temperatureSchema = z.enum(['cold', 'warm']);
const attributedRole = z.union([z.literal('parent'), workerRoleSchema, z.literal('unattributed')]);

export const orchestrationResultSchema = z.strictObject({
  version: z.literal(1),
  run: z.strictObject({
    suiteRevision: z.string().regex(/^[0-9a-f]{64}$/),
    policyVersion: z.string().regex(/^[0-9a-f]{64}$/),
    startedAt: z.iso.datetime(),
    arm: armSchema,
    temperature: temperatureSchema,
    repeat: z.number().int().min(1).max(5),
    incomplete: z.literal(true).optional(),
  }),
  models: z
    .array(
      z.strictObject({
        role: z.union([z.literal('parent'), workerRoleSchema]),
        id: z.string().min(1),
        backend: z.string().min(1),
        effort: z.string().nullable(),
        pricing: z
          .record(z.string(), z.unknown())
          .refine(value => Object.keys(value).length > 0, 'Pricing is required'),
        pricingSource: z.string().min(1),
        catalogFetchedAt: z.iso.datetime(),
      })
    )
    .min(1),
  cacheTtl: z.enum(['5m', '1h']),
  attempts: z.array(
    z.strictObject({
      task: z.string().min(1),
      role: attributedRole,
      // An ordinal within the run, never a session id.
      sessionOrdinal: count,
      model: z.string().min(1),
      status: z.enum(['completed', 'failed', 'refused', 'interrupted']),
      usage: z.strictObject({
        uncachedInput: nullableCount,
        cacheWrite: nullableCount,
        cacheRead: nullableCount,
        output: nullableCount,
        reasoning: nullableCount,
      }),
      providerUsd: z.number().nonnegative().nullable(),
      credits: z.number().nonnegative().nullable(),
      // Per-request latency is not measured by the budget ledger; the outcome carries the task's.
      latencyMs: nullableCount,
      kind: z.enum(['first', 'retry', 'repair', 'escalation']),
    })
  ),
  outcomes: z.array(
    z.strictObject({
      task: z.string().min(1),
      type: z.enum(ORCHESTRATION_TASK_TYPES),
      accepted: z.boolean(),
      oracle: z.enum(['objective', 'objective+human-pending']),
      failures: z.array(z.string().max(500)).max(32),
      retries: count,
      escalations: count,
      workerCount: count,
      budgetStops: count,
      // The harness refused a request for this cell, so `accepted` says nothing about the work.
      harnessLimited: z.boolean().default(false),
      latencyMs: count,
    })
  ),
});
export type OrchestrationResult = z.infer<typeof orchestrationResultSchema>;
export type OrchestrationAttempt = OrchestrationResult['attempts'][number];

/** Keep the stopped-run flag in raw report data without changing how a checkpoint resumes. */
export function markIncompleteRun(results: readonly OrchestrationResult[]): OrchestrationResult[] {
  return results.map(result => ({ ...result, run: { ...result.run, incomplete: true } }));
}

/** A field the provider did not report stays null; a zero would read as a measured zero. */
export function normalizeUsage(raw: Partial<Record<keyof OrchestrationAttempt['usage'], number | null>>) {
  const pick = (value: number | null | undefined) =>
    typeof value === 'number' && Number.isFinite(value) ? value : null;
  return {
    uncachedInput: pick(raw.uncachedInput),
    cacheWrite: pick(raw.cacheWrite),
    cacheRead: pick(raw.cacheRead),
    output: pick(raw.output),
    reasoning: pick(raw.reasoning),
  };
}
