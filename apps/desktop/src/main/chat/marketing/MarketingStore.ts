import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';
import { PRODUCT_MARKETING_ANGLES } from '@bike4mind/common';
import { marketingProductIdSchema, type MarketingCommandSet } from '@shared/marketing';
import { PreferenceFile } from '../../preferenceFile';
import { nextBackoff, type LedgerDraft, type ProductLedger } from './caps';

/** Enough history for today's caps and recent feature names; older entries are dropped as new ones land. */
export const LEDGER_DRAFTS_KEPT = 50;

/**
 * `<userData>/marketing-state.json`, deliberately outside `<userData>/marketing/`: that subtree holds
 * run folders shared with run sessions, and a session that could write this file could lift its own
 * caps or forge a command approval.
 */
export function marketingStatePath(userDataDir: string): string {
  return join(userDataDir, 'marketing-state.json');
}

/** A product's id: the first 12 hex characters of a sha256 of its real (symlink-resolved) root. */
export function productIdFor(realRoot: string): string {
  return createHash('sha256').update(realRoot).digest('hex').slice(0, 12);
}

const isoDateSchema = z.string().refine(value => !Number.isNaN(Date.parse(value)));

const commandSetSchema: z.ZodType<MarketingCommandSet> = z.object({
  install: z.string().optional(),
  start: z.string(),
  url: z.string().optional(),
  seed: z.string(),
  toolchain: z.array(z.string()),
});

const approvalSchema = z.object({
  hash: z.string().regex(/^[a-f0-9]{64}$/),
  commands: commandSetSchema,
  approvedAt: isoDateSchema,
});

const ledgerDraftSchema = z.object({
  productionId: z.string().min(1),
  angle: z.enum(PRODUCT_MARKETING_ANGLES),
  savedAt: isoDateSchema,
  chainDepth: z.number().int().min(0),
  feature: z.string().optional(),
  commitSha: z.string().optional(),
});

const outcomeSchema = z.enum(['saved', 'skipped', 'failed']);

const productSchema = z.object({
  root: z.string().min(1),
  enabled: z.boolean(),
  approved: approvalSchema.optional(),
  lastRun: z.object({ at: isoDateSchema, outcome: outcomeSchema, message: z.string().optional() }).optional(),
  ledger: z.object({
    drafts: z.array(ledgerDraftSchema).transform(drafts => drafts.slice(-LEDGER_DRAFTS_KEPT)),
    lastAutomaticRunAt: isoDateSchema.optional(),
    consecutiveFailures: z.number().int().min(0),
    backoffUntil: isoDateSchema.optional(),
    cursorSha: z.string().optional(),
  }),
});

export type MarketingApproval = z.infer<typeof approvalSchema>;
export type MarketingProductRecord = z.infer<typeof productSchema>;

export type MarketingStoreState = {
  experimentEnabled: boolean;
  products: Record<string, MarketingProductRecord>;
};

/** `approved: null` withdraws an approval. A product not yet in the store needs `root`. */
export type MarketingProductPatch = { root?: string; enabled?: boolean; approved?: MarketingApproval | null };

type RunRecordBase = { at: string; trigger: 'automatic' | 'manual'; message?: string };

/** A failed run carries no cursor: the cursor moves only on a run that saved or skipped. */
export type MarketingRunRecord =
  (RunRecordBase & { kind: 'saved' | 'skipped'; cursorSha?: string }) | (RunRecordBase & { kind: 'failed' });

/**
 * Inputs are validated by each mutator, so this parse never drops a product a mutator wrote.
 * Field by field: a malformed product is dropped on its own, so a bad hand edit costs that product
 * (which then needs setup and approval again), never the others. Anything unreadable is the default:
 * experiment off, no products.
 */
export function parseMarketingState(value: unknown): MarketingStoreState {
  const outer = z.object({ experimentEnabled: z.unknown(), products: z.unknown() }).partial().safeParse(value);
  if (!outer.success) return { experimentEnabled: false, products: {} };
  const storedProducts = z.record(z.string(), z.unknown()).safeParse(outer.data.products);
  const products: Record<string, MarketingProductRecord> = {};
  for (const [id, entry] of Object.entries(storedProducts.success ? storedProducts.data : {})) {
    const parsed = productSchema.safeParse(entry);
    if (marketingProductIdSchema.safeParse(id).success && parsed.success) products[id] = parsed.data;
  }
  return { experimentEnabled: outer.data.experimentEnabled === true, products };
}

function emptyLedger(): ProductLedger {
  return { drafts: [], consecutiveFailures: 0 };
}

/**
 * The experiment switch and per-product state: root, enabled, command approval and cap ledger.
 * Ledger field ownership: `appendDraft` (saveDraft, mid-run) writes only `drafts`; `recordRun` (the
 * runner teardown) is the only writer of `cursorSha`, `consecutiveFailures`, `backoffUntil` and
 * `lastAutomaticRunAt`. `setProduct` never touches the ledger.
 */
export class MarketingStore extends PreferenceFile<MarketingStoreState> {
  constructor(filePath: string) {
    super(filePath, parseMarketingState, 'MARKETING');
  }

  setExperiment(enabled: boolean): Promise<MarketingStoreState> {
    return this.update({ experimentEnabled: enabled });
  }

  async setProduct(productId: string, patch: MarketingProductPatch): Promise<MarketingStoreState> {
    marketingProductIdSchema.parse(productId);
    const existing = this.current().products[productId];
    const root = patch.root ?? existing?.root;
    if (!root) throw new Error(`A new marketing product needs a root: ${productId}`);
    const { approved: previousApproval, ...rest } = existing ?? { enabled: false, ledger: emptyLedger() };
    const approved = patch.approved
      ? approvalSchema.parse(patch.approved)
      : patch.approved === null
        ? undefined
        : previousApproval;
    const next: MarketingProductRecord = {
      ...rest,
      root,
      enabled: patch.enabled ?? rest.enabled,
      ...(approved ? { approved } : {}),
    };
    return this.withProduct(productId, next);
  }

  /** Called by saveDraft as each draft lands, so the caps see it before the run ends. */
  async appendDraft(productId: string, draft: LedgerDraft): Promise<MarketingStoreState> {
    const product = this.requireProduct(productId);
    const drafts = [...product.ledger.drafts, ledgerDraftSchema.parse(draft)].slice(-LEDGER_DRAFTS_KEPT);
    return this.withProduct(productId, { ...product, ledger: { ...product.ledger, drafts } });
  }

  /** The runner teardown's single write per run: outcome, schedule, backoff and cursor. */
  async recordRun(productId: string, run: MarketingRunRecord): Promise<MarketingStoreState> {
    const product = this.requireProduct(productId);
    // Validated here: the whole-state parse would otherwise drop the product over one bad timestamp.
    isoDateSchema.parse(run.at);
    const ledger: ProductLedger = { ...product.ledger };
    if (run.trigger === 'automatic') ledger.lastAutomaticRunAt = run.at;
    if (run.kind === 'failed') {
      ledger.consecutiveFailures += 1;
      ledger.backoffUntil = nextBackoff(ledger.consecutiveFailures, new Date(run.at)).toISOString();
    } else {
      ledger.consecutiveFailures = 0;
      delete ledger.backoffUntil;
      if (run.cursorSha !== undefined) ledger.cursorSha = run.cursorSha;
    }
    const lastRun = { at: run.at, outcome: run.kind, ...(run.message === undefined ? {} : { message: run.message }) };
    return this.withProduct(productId, { ...product, lastRun, ledger });
  }

  /** Writes the in-memory state again, after a failed write left the file behind it. */
  retryPersist(): Promise<MarketingStoreState> {
    return this.replace(this.current());
  }

  private requireProduct(productId: string): MarketingProductRecord {
    const product = this.current().products[productId];
    if (!product) throw new Error(`Unknown marketing product: ${productId}`);
    return product;
  }

  private withProduct(productId: string, product: MarketingProductRecord): Promise<MarketingStoreState> {
    const state = this.current();
    return this.replace({ ...state, products: { ...state.products, [productId]: product } });
  }
}
