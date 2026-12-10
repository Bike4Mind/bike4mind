import { z } from 'zod';
import { productionIdSchema } from './productions';

/**
 * The experimental "From your product" feature's boundary between Desktop main (the runner and
 * scheduler own all state and every side effect) and the renderer (settings switch, Products
 * strip, review view). Every renderer-to-main payload is checked by a strict schema below.
 */

export type MarketingProductStatus =
  | 'needs-setup'
  | 'commands-unapproved'
  | 'commands-changed'
  | 'ready'
  | 'starting'
  | 'running'
  | 'backing-off'
  | 'paused';

/**
 * The one run in progress. 'starting' covers a Make posts click from the moment it is accepted
 * until the run's session exists (checks, toolchain preflight, run folder); it has no session yet.
 */
export type MarketingActiveRun =
  | { status: 'starting'; productId: string; startedAt: string }
  | { status: 'running'; productId: string; sessionId: string; startedAt: string };

export interface MarketingProduct {
  /** First 12 hex characters of a digest of the product root. */
  id: string;
  root: string;
  name: string;
  enabled: boolean;
  status: MarketingProductStatus;
  lastRun?: { at: string; outcome: 'saved' | 'skipped' | 'failed'; message?: string };
  /** ISO 8601, or null when no automatic run is scheduled. */
  nextRunAt: string | null;
  draftsWaiting: number;
  draftsToday: number;
  maxDraftsPerDay: number;
  setupErrors: string[];
  /**
   * Set while the product's current command set is not approved (status 'commands-unapproved' or
   * 'commands-changed'): the exact lines an approval would let a run execute.
   */
  pendingApproval?: MarketingPendingApproval;
}

export interface MarketingPendingApproval {
  commands: MarketingCommandSet;
  /** The fingerprint of exactly `commands`; approveCommands takes it back and refuses any other. */
  hash: string;
  /** Always true: the dev server, install and seed run outside the shell sandbox, as the user's own commands do. */
  runsOutsideSandbox: true;
}

/** The exact commands a marketing run may execute, shown to the user before they approve them. */
export interface MarketingCommandSet {
  install?: string;
  start: string;
  /**
   * The local URL the run's browser opens and logs in at. Absent only in an approval stored before
   * it joined the set, which therefore no longer matches and asks for a re-approval.
   */
  url?: string;
  seed: string;
  /** The exact hyperframes, ffmpeg, ffprobe and git invocations. */
  toolchain: string[];
}

export interface MarketingState {
  experimentEnabled: boolean;
  products: MarketingProduct[];
  activeRun: MarketingActiveRun | null;
}

/** What approveCommands refuses with when the brand file changed under the user; the renderer matches it to reload the dialog. */
export const MARKETING_COMMANDS_CHANGED_MESSAGE = 'The commands changed. Review them again.';

export type MarketingResult<T = undefined> = { ok: true; value?: T } | { ok: false; message: string };

export const marketingProductIdSchema = z.string().regex(/^[a-f0-9]{12}$/);

export const marketingProductRefSchema = z.object({ productId: marketingProductIdSchema }).strict();
export type MarketingProductRef = z.infer<typeof marketingProductRefSchema>;

export const marketingApproveCommandsSchema = z
  .object({ productId: marketingProductIdSchema, hash: z.string().regex(/^[a-f0-9]{64}$/) })
  .strict();
export type MarketingApproveCommands = z.infer<typeof marketingApproveCommandsSchema>;

export const marketingMakePostsSchema = z
  .object({ productId: marketingProductIdSchema, note: z.string().max(500).optional() })
  .strict();
export type MarketingMakePosts = z.infer<typeof marketingMakePostsSchema>;

export const marketingRedoSchema = z
  .object({ productionId: productionIdSchema, note: z.string().min(1).max(500) })
  .strict();
export type MarketingRedo = z.infer<typeof marketingRedoSchema>;

export const marketingDecisionSchema = z
  .object({
    productionId: productionIdSchema,
    decision: z.enum(['approve', 'reject']),
    note: z.string().max(1000).optional(),
  })
  .strict();
export type MarketingDecision = z.infer<typeof marketingDecisionSchema>;

export const marketingSetEnabledSchema = z.object({ enabled: z.boolean() }).strict();
export type MarketingSetEnabled = z.infer<typeof marketingSetEnabledSchema>;

export const marketingSetProductSchema = z
  .object({ productId: marketingProductIdSchema, enabled: z.boolean() })
  .strict();
export type MarketingSetProduct = z.infer<typeof marketingSetProductSchema>;

export interface MarketingApi {
  state(): Promise<MarketingState>;
  setExperimentEnabled(request: MarketingSetEnabled): Promise<MarketingState>;
  setProductEnabled(request: MarketingSetProduct): Promise<MarketingState>;
  startSetup(request: MarketingProductRef): Promise<{ sessionId: string }>;
  commandsFor(request: MarketingProductRef): Promise<MarketingCommandSet>;
  /** `hash` is the pendingApproval hash the user was shown; refused if the commands changed since. */
  approveCommands(request: MarketingApproveCommands): Promise<MarketingState>;
  /** Opens the product's brand file in the user's editor; main resolves the path from the product id. */
  openBrandFile(request: MarketingProductRef): Promise<MarketingResult>;
  makePosts(request: MarketingMakePosts): Promise<MarketingResult>;
  redo(request: MarketingRedo): Promise<MarketingResult>;
  decide(request: MarketingDecision): Promise<MarketingResult<{ folder?: string }>>;
  /** Main pushes the whole state on every change; returns the unsubscribe. */
  onState(listener: (state: MarketingState) => void): () => void;
}
