import { z } from 'zod';
import type {
  LocalUsage,
  LocalUsageBar,
  LocalUsageFigures,
  LocalUsageResult,
  LocalUsageRow,
  LocalUsageScope,
  UsageGranularity,
  UsageWindowId,
} from '../usage';

/*
 * Usage of self-hosted models, counted by the host from the conversations it stores (since 1.6,
 * host capability `localUsage`). The host owns the scan and its cache, so every client of one
 * host shares a single read of its transcripts.
 */

const count = z.number().int().nonnegative();
const amount = z.number().nonnegative();

const usageWindowSchema = z.enum(['last-24-hours', 'last-30-days']) satisfies z.ZodType<UsageWindowId>;
const granularitySchema = z.enum(['hour', 'day']) satisfies z.ZodType<UsageGranularity>;
const scopeSchema = z.enum(['device', 'account', 'none']) satisfies z.ZodType<LocalUsageScope>;

const figuresSchema = z.strictObject({
  replies: count,
  outputTokens: count,
  contextTokens: count,
  timedReplies: count,
  evalTokens: count,
  evalMs: amount,
  estimatedReplies: count,
  estimatedEvalTokens: count,
  estimatedEvalMs: amount,
  promptTokens: count,
  promptMs: amount,
  loads: count,
  loadMs: amount,
  draftTokens: count,
  draftAccepted: count,
}) satisfies z.ZodType<LocalUsageFigures>;

const barSchema = z.strictObject({
  startsAt: z.string(),
  replies: count,
  outputTokens: count,
}) satisfies z.ZodType<LocalUsageBar>;

const rowSchema = z.strictObject({
  key: z.string(),
  label: z.string(),
  detail: z.string().optional(),
  replies: count,
  outputTokens: count,
  evalTokens: count,
  evalMs: amount,
  estimatedEvalTokens: count,
  estimatedEvalMs: amount,
}) satisfies z.ZodType<LocalUsageRow>;

const localUsageSchema = z.strictObject({
  window: usageWindowSchema,
  granularity: granularitySchema,
  bars: z.array(barSchema),
  totals: figuresSchema,
  byModel: z.array(rowSchema),
  byServer: z.array(rowSchema),
  allTimeReplies: count,
  scope: scopeSchema,
  account: z.string().optional(),
  readAt: z.number(),
}) satisfies z.ZodType<LocalUsage>;

/** A failed transcript read is an answer, not a protocol error: the screen shows its message. */
const localUsageResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true), usage: localUsageSchema }),
  z.strictObject({ ok: z.literal(false), error: z.string() }),
]) satisfies z.ZodType<LocalUsageResult>;

export const usageMethods = {
  // `force` reads the transcripts again rather than answering from the host's brief cache.
  'usage/local': {
    params: z.strictObject({ window: usageWindowSchema, force: z.boolean().optional() }),
    result: localUsageResultSchema,
  },
} as const;
