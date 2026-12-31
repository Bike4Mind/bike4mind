import { z } from 'zod';
import { IBaseRepository } from './BaseTypes';
import { IMongoDocument } from './common';

/**
 * Billing unit for a price row. per_token rows overlay ModelInfo.pricing (the
 * getTextModelCost path); other units are read by their own settlement paths
 * (per_minute: realtime voice, per_image: image generation).
 */
export const MODEL_PRICE_UNITS = ['per_token', 'per_minute', 'per_image'] as const;

export type ModelPriceUnit = (typeof MODEL_PRICE_UNITS)[number];

/**
 * One pricing tier, same shape as ModelInfo.pricing values. The audio_*
 * fields exist for realtime voice models, whose provider bills audio tokens
 * at their own rates (text maps onto input/cache_read/output); absent audio
 * fields mean "not an audio model". Must stay in sync with normalizePricing
 * in packages/database/src/seeds/seedModelPrices.ts, or a reprice touching
 * only the unlisted field compares as "same price" and never propagates.
 */
export const ModelPriceTier = z.object({
  input: z.number().nonnegative(),
  output: z.number().nonnegative(),
  cache_read: z.number().nonnegative().optional(),
  cache_write: z.number().nonnegative().optional(),
  image_input: z.number().nonnegative().optional(),
  audio_input: z.number().nonnegative().optional(),
  audio_cache_read: z.number().nonnegative().optional(),
  audio_output: z.number().nonnegative().optional(),
});

export type IModelPriceTier = z.infer<typeof ModelPriceTier>;

/**
 * One versioned provider price for one model. Rows are append-only: a
 * reprice is a NEW row with a later effectiveFrom, never an edit, so
 * "what did we believe this model cost at time T" stays answerable
 * (invoice reconciliation) and every change carries provenance.
 */
export const ModelPrice = z.object({
  id: z.string().optional(),
  /** Exact ModelInfo.id the row prices. */
  modelId: z.string(),
  unit: z.enum(MODEL_PRICE_UNITS).default('per_token'),
  /**
   * Tier map mirroring ModelInfo.pricing: keys are inclusive upper bounds on
   * the prompt's input tokens (stringified numbers - JSON/Mongo map keys), and
   * the largest key also covers every prompt above it. {272000: a, 1050000: b}
   * bills a up to 272,000 tokens and b above; {0: a} bills every prompt at a.
   * Values are in USD per token
   * (per minute/image for non-token units, using `input` as the unit rate).
   * Keys must be digits: Number('anything else') is NaN, which scrambles
   * getTextModelCost tier selection.
   */
  pricing: z.record(z.string().regex(/^\d+$/, 'tier keys must be numeric token thresholds'), ModelPriceTier),
  /** The row prices calls made at or after this instant, until a newer row starts. */
  effectiveFrom: z.date(),
  /** Provenance: 'adapter-seed', an invoice reference, a price-page URL, etc. */
  note: z.string().optional(),
  /** Admin who appended the row (reprice/revert); absent on seeded rows. */
  repricedBy: z.string().optional(),
  createdAt: z.date(),
  updatedAt: z.date(),
});

export type IModelPrice = z.infer<typeof ModelPrice>;

/**
 * Note prefix stamped by model discovery on rows it appends (full form
 * 'discovery:<source>@<iso-date>'). Rows carrying it are automation rows: a
 * strictly newer price seed may supersede them, unlike operator reprices,
 * which are immune forever. Must stay distinct from the seed note
 * ('adapter-seed', pinned in packages/database seedModelPrices.SEED_NOTE) and
 * is mirrored as a literal in ModelPricingCatalog.tsx, which cannot import
 * server packages.
 */
export const DISCOVERY_PRICE_NOTE_PREFIX = 'discovery:';

/** The source on a discovery row recorded from an adapter price literal rather than a feed. */
export const ADAPTER_LITERAL_PRICE_SOURCE = 'adapter-literal';

export type IModelPriceDocument = IModelPrice & IMongoDocument;

/** Zod schema for appending a row (server sets id/timestamps). Repositories
 * must parse against this before persisting: Mongoose alone accepts empty
 * maps and non-numeric tier keys, both of which corrupt billing. */
export const ModelPriceInput = ModelPrice.omit({ id: true, createdAt: true, updatedAt: true });

export type IModelPriceInput = z.infer<typeof ModelPriceInput>;

export interface IModelPriceRepository extends IBaseRepository<IModelPriceDocument> {
  /** Append one price row (append-only: never edits an existing row). */
  append(row: IModelPriceInput): Promise<IModelPriceDocument | null>;

  /** All rows in force at the given time (default now): newest effectiveFrom <= at, one per model+unit. */
  rowsInForce(at?: Date): Promise<IModelPrice[]>;

  /** Newest row per model+unit among rows carrying exactly this note, regardless of effectiveFrom. */
  newestRowsWithNote(note: string): Promise<IModelPrice[]>;

  /** Full history for one model, newest first (audit / invoice disputes). */
  historyForModel(modelId: string): Promise<IModelPrice[]>;
}
