import { UNNAMED_ACCOUNT_PAYER } from './billingOrganization';
import { z } from 'zod';
import { ModelIdSchema } from './modelId';
import { PUBLIC_LAKES_RETRIEVAL_DESCRIPTION, PublicLakeScopeSchema } from './publicLakes';
import { CompletionSseErrorEventSchema } from './cliCompletions';
import { ChatToolModeSchema } from './promptMeta';
import { MAX_THINKING_BUDGET_TOKENS } from '../constants/llmLimits';
import { CLIENT_UNLIMITED_HISTORY_VALUE, ChatCompletionInvokeParamsSchema, LLMApiRequestBodySchema } from '../llm';
import { ChatCompletionCreateInputSchema } from './openai';
// Specific file, not the `../types` barrel - see the note in cliCompletions.ts.
import { QUEST_OUTCOME_ERROR_CODES } from '../types/entities/SessionTypes';

/**
 * Wire shapes for POST /api/v1/turns (sessionTurns.contract.ts): add a turn to a session, or start
 * one, and stream it back as SSE. Served by the ChatCompletion service
 * (apps/client/server/chatCompletion/external/turnsRoute.ts), which validates with these exact
 * objects. Deliberately narrower than the web composer's LLMApiRequestBody (llm.ts): the fields a
 * caller needs to pick a model and attach files, nothing else yet. The composer's own extras live in
 * SessionTurnComposerOptionsSchema below. Wire fields are snake_case
 * (api-contract/CONVENTIONS.md section 2); the route maps them onto the camelCase invoke params.
 */

/** History window when the caller sends none; matches the POST /api/chat default. */
export const DEFAULT_SESSION_TURN_HISTORY_COUNT = 10;

const MAX_TURN_FILE_IDS = 100;

const FileIdListSchema = z.array(z.string().min(1)).max(MAX_TURN_FILE_IDS);

export const DESKTOP_SHELL_RESULT_PATH = '/api/v1/turns/desktop-shell-result';
export const DESKTOP_SHELL_RESULT_LIMIT = 24_000;
export const DESKTOP_SHELL_TIMEOUT_MS = 180_000;

export const DesktopShellInputSchema = z.object({
  command: z
    .string()
    .min(1)
    .max(8_000)
    .refine(command => command.trim().length > 0),
  description: z.string().trim().min(1).max(240),
  cwd: z.string().max(1_024).optional(),
});

export const DesktopDirectoryInputSchema = z.object({
  path: z.string().trim().min(1).max(1_024),
  reason: z.string().trim().min(1).max(500),
});

export const DesktopShellResultSchema = z.object({
  call_id: z.string().uuid(),
  output: z.string().max(DESKTOP_SHELL_RESULT_LIMIT),
});

export const SessionTurnRequestSchema = z.object({
  session_id: z
    .string()
    .min(1)
    .optional()
    .describe(
      'The session (notebook) to add the turn to. It must already exist. Send exactly one of `session_id` or `new_session`.'
    ),
  new_session: z
    .literal(true)
    .optional()
    .describe(
      'Start a new session for this turn instead of adding to one. Send exactly one of `session_id` or `new_session`.'
    ),
  message: z.string().min(1).describe('The user message for this turn.'),
  model: ModelIdSchema.describe('Model id, as listed by `GET /api/v1/models`.'),
  temperature: z.number().min(0).max(2).optional(),
  top_p: z.number().min(0).max(1).optional(),
  max_tokens: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('Output ceiling. Omit it to let the server size it for the model.'),
  thinking: z
    .object({
      enabled: z.boolean(),
      budget_tokens: z.number().int().positive().max(MAX_THINKING_BUDGET_TOKENS).optional(),
    })
    .optional(),
  message_file_ids: FileIdListSchema.optional().describe('Files attached to this message.'),
  fab_file_ids: FileIdListSchema.optional().describe('Workbench files to put in context for this turn.'),
  project_id: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Project to run the turn in: its instructions and files are put in context, as for a turn sent from the project in the web app. With `prompt_mode` set, the project is still checked but its instructions and files are left out. When omitted, a signed-in turn without `prompt_mode` uses the project that holds the notebook if exactly one readable project does; an API key must name it. The caller must be able to read the project, and an API key must hold `projects:read` and `files:read`.'
    ),
  // The web send path uses this value as its "unlimited history" slider mark, which the core turns
  // into no window at all. Refused here so a count on the public contract only ever means a count.
  history_count: z
    .number()
    .int()
    .nonnegative()
    .refine(count => count !== CLIENT_UNLIMITED_HISTORY_VALUE, {
      message: `history_count ${CLIENT_UNLIMITED_HISTORY_VALUE} is reserved; send another count.`,
    })
    .optional()
    .describe(
      `Earlier turns of the session to send as context. Defaults to ${DEFAULT_SESSION_TURN_HISTORY_COUNT}. ` +
        `${CLIENT_UNLIMITED_HISTORY_VALUE} is reserved and rejected with 422.`
    ),
  prompt_mode: z
    .enum(['raw', 'grounded', 'surface'])
    .optional()
    .describe(
      'How much of the system stack to place in front of the model. Unset keeps the full stack the web app uses.'
    ),
  organization_id: z
    .string()
    .nullable()
    .optional()
    .describe(`Organization to bill. \`null\` bills personal credits; omitted bills ${UNNAMED_ACCOUNT_PAYER}.`),
  client_submitted_at: z
    .number()
    .optional()
    .describe('Epoch ms when the client submitted the message, for the turn timing log.'),
  public_lakes: PublicLakeScopeSchema.optional().describe(PUBLIC_LAKES_RETRIEVAL_DESCRIPTION),
  tool_mode: ChatToolModeSchema.optional().describe(
    '`fast` runs the turn with no tools. `smart` offers the tools suited to the message. Omitted keeps the web ' +
      'app defaults, except that an MCP key behaves as `fast`.'
  ),
  skip_auto_offers: z
    .boolean()
    .optional()
    .describe('Do not attach the tools the server would otherwise offer on its own for this turn.'),
  desktop_shell: z.literal(true).optional().describe('The sending desktop can handle approved local shell calls.'),
  desktop_directory: z.literal(true).optional().describe('The sending desktop can show folder access requests.'),
});
export type SessionTurnRequest = z.infer<typeof SessionTurnRequestSchema>;

/**
 * What the web composer sends beyond the public request: its own camelCase invoke params, under a
 * `composer` key that the route accepts only from a signed-in session, never an API key. Kept out
 * of SessionTurnRequestSchema so the public contract and its OpenAPI spec do not grow with web-only
 * switches. `historyCount` here may carry the web "unlimited" mark that `history_count` refuses, and
 * `fabFileIds` / `messageFileIds` are not capped at MAX_TURN_FILE_IDS because the composer sends its
 * whole workbench.
 */
export const SessionTurnComposerOptionsSchema = ChatCompletionInvokeParamsSchema.pick({
  questId: true,
  correctsQuestId: true,
  extraContextMessages: true,
  dashboardParams: true,
  skipAutoOffers: true,
  enableMementos: true,
  enableArtifacts: true,
  enableAgents: true,
  enableLattice: true,
  tools: true,
  mcpServers: true,
  disabledMcpConnections: true,
  enabledPlatformMcpConnections: true,
  projectId: true,
  researchMode: true,
  timezone: true,
  agentMode: true,
  imageConfig: true,
  audioConfig: true,
  deepResearchConfig: true,
  historyCount: true,
  fabFileIds: true,
})
  .partial()
  .extend({
    // An omitted composer list must fall back to the public message_file_ids.
    messageFileIds: ChatCompletionInvokeParamsSchema.shape.messageFileIds.unwrap().optional(),
    messageOnlyFileIds: LLMApiRequestBodySchema.shape.messageOnlyFileIds,
    // The model stays the request's `model`; these are the rest of the composer's LLM params.
    params: ChatCompletionCreateInputSchema.omit({ model: true }).partial().optional(),
    // Sent by a client that reads `model_switch` off the `turn` event; without it a limit refuses the turn.
    allowModelSwitch: z.boolean().optional(),
    // Asks for a free try of the trial model named by the request's `model`. The server decides
    // (packages/server-utils/src/billing/modelTrial.ts) and answers 403 model_trial_unavailable otherwise.
    modelTrial: z.boolean().optional(),
  });
export type SessionTurnComposerOptions = z.infer<typeof SessionTurnComposerOptionsSchema>;

/**
 * Event fields are snake_case (CONVENTIONS.md section 2), except in `meta` and `error`: those are the
 * completions stream's shared events (buildMetaEvent, formatSSEError) and keep its `requestId`.
 */
const SessionTurnMetaEventSchema = z.object({
  type: z.literal('meta'),
  requestId: z.string(),
});

export const MODEL_SWITCH_REASONS = ['daily_limit', 'out_of_credits'] as const;
export type ModelSwitchReason = (typeof MODEL_SWITCH_REASONS)[number];

/** The free-tier daily cap or an empty balance rules out `from`, so the turn runs on the cheap-lane model `to`. */
export const SessionTurnModelSwitchSchema = z.object({
  from: z.string(),
  to: z.string(),
  reason: z.enum(MODEL_SWITCH_REASONS),
});
export type SessionTurnModelSwitch = z.infer<typeof SessionTurnModelSwitchSchema>;

/** Sent once the quest exists, with its refusal if it already failed before dispatch. */
const SessionTurnStartedEventSchema = z.object({
  type: z.literal('turn'),
  quest_id: z.string(),
  session_id: z.string(),
  model_switch: SessionTurnModelSwitchSchema.optional().describe(
    'Set only for a signed-in web composer that asked for it. A request made with an API key always runs on the model it names.'
  ),
  refusal: z
    .object({
      message: z.string().optional(),
      error_code: z.enum(QUEST_OUTCOME_ERROR_CODES).optional(),
    })
    .optional(),
});

/**
 * `slot` is an index into the quest's reply slots (`replies[]`; thinking models put the thinking
 * text in an earlier slot than the answer). A `delta` appends `text` to that slot.
 */
const SessionTurnDeltaEventSchema = z.object({
  type: z.literal('delta'),
  quest_id: z.string(),
  slot: z.number().int().nonnegative(),
  text: z.string(),
});

/** The slot was reset or rewritten (a retry, a rapid-reply handoff): `text` replaces it whole. */
const SessionTurnReplaceEventSchema = z.object({
  type: z.literal('replace'),
  quest_id: z.string(),
  slot: z.number().int().nonnegative(),
  text: z.string(),
});

export const SESSION_TURN_SETTLED_STATUSES = ['done', 'stopped'] as const;

/**
 * The turn reached a terminal status. Sent once, after the last delta and before `[DONE]`. `failed`
 * covers refusals that carry no `error_code` (a model the plan or organization does not allow), which
 * settle as `done` with an explanation in the slots.
 */
const SessionTurnSettledEventSchema = z.object({
  type: z.literal('settled'),
  quest_id: z.string(),
  status: z.enum(SESSION_TURN_SETTLED_STATUSES),
  failed: z.boolean(),
  credits_used: z.number().optional(),
  error_code: z.enum(QUEST_OUTCOME_ERROR_CODES).optional(),
});

export const SessionTurnDesktopShellEventSchema = z.object({
  type: z.literal('desktop_shell'),
  quest_id: z.string(),
  call_id: z.string().uuid(),
  input: DesktopShellInputSchema,
  expires_at: z.number().int(),
});
export type SessionTurnDesktopShellEvent = z.infer<typeof SessionTurnDesktopShellEventSchema>;

export const SessionTurnDesktopDirectoryEventSchema = SessionTurnDesktopShellEventSchema.extend({
  type: z.literal('desktop_directory'),
  input: DesktopDirectoryInputSchema,
});
export type SessionTurnDesktopDirectoryEvent = z.infer<typeof SessionTurnDesktopDirectoryEventSchema>;
export type SessionTurnDesktopToolEvent = SessionTurnDesktopShellEvent | SessionTurnDesktopDirectoryEvent;

export const SessionTurnStreamEventSchema = z.union([
  SessionTurnMetaEventSchema,
  SessionTurnStartedEventSchema,
  SessionTurnDeltaEventSchema,
  SessionTurnReplaceEventSchema,
  SessionTurnSettledEventSchema,
  SessionTurnDesktopShellEventSchema,
  SessionTurnDesktopDirectoryEventSchema,
  CompletionSseErrorEventSchema,
]);
export type SessionTurnStreamEvent = z.infer<typeof SessionTurnStreamEventSchema>;
export type SessionTurnSettledEvent = z.infer<typeof SessionTurnSettledEventSchema>;
/** The reply-slot events, produced by the frame differ in the turns route. */
export type SessionTurnSlotEvent =
  z.infer<typeof SessionTurnDeltaEventSchema> | z.infer<typeof SessionTurnReplaceEventSchema>;

/** Same `data:` framing as serializeSSEEvent (utils/sseEvents.ts), for the turn event union. */
export function serializeSessionTurnEvent(event: SessionTurnStreamEvent): string {
  return `data: ${JSON.stringify(event)}\n\n`;
}
