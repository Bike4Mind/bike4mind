import type { AnyBulkWriteOperation } from 'mongoose';
import { worstState, type DisplayState, type ProductMonitoring, type StatusProductDoc } from '@bike4mind/common/status';
import {
  STATUS_PROBE_RESULT_RETENTION_DAYS,
  type IStatusProbeResultDoc,
  type IStatusProbeStateDoc,
} from '@bike4mind/database';
import { productIntervalKey } from './ecosystem';
import { checkProductContract } from './probes/productContract';
import { checkProductStatic } from './probes/productStatic';
import { resolveThresholds, stepProbeState, type ProbeStateRecord, type StepInput } from './hysteresis';
import type { ProbeFailImpact, ProbeHysteresis, ProbeResult } from './registry';
import { isProbeDue, type TickMode } from './schedule';

export const PRODUCT_PROBE_INTERVAL_SEC = 300;
export const PRODUCT_PROBE_HYSTERESIS: ProbeHysteresis = { fail: 2, recover: 2 };
const DAY_MS = 24 * 60 * 60 * 1000;

/** `discardBody` is for a caller that reads only the status: no body cap applies, and it must cancel the body. */
export type ProductFetch = (url: string, init: RequestInit, options?: { discardBody?: boolean }) => Promise<Response>;

export interface ProductCheckRow {
  name: string;
  state: DisplayState;
}

/**
 * `unknown` marks a result that says nothing about the product (blocked address, missing token,
 * unreadable body): it shows as unknown and leaves the counters and settled state untouched.
 */
export interface ProductProbeResult extends ProbeResult {
  failImpact?: ProbeFailImpact;
  unknown?: boolean;
  checks?: ProductCheckRow[];
  /** Alias only: the mirrored probe state, taken as is since that probe already applied its own hysteresis. */
  mirrored?: DisplayState;
}

export interface ProductCheckContext {
  fetch: ProductFetch;
  signal: AbortSignal;
  nowMs: () => number;
  /** The detail token, or null for the anonymous tier. */
  token: string | null;
}

export type ProductChecker = (product: StatusProductDoc, ctx: ProductCheckContext) => Promise<ProductProbeResult>;
export type ProductCheckers = Partial<Record<ProductMonitoring, ProductChecker>>;

export const DEFAULT_PRODUCT_CHECKERS: ProductCheckers = { contract: checkProductContract, static: checkProductStatic };

export interface ProductProbeView {
  state: DisplayState;
  lastChangeAt: Date;
  lastResultAt: Date;
  lastErrorClass?: string;
  checks?: ProductCheckRow[];
}

export interface ProductProbePhaseResult {
  /** By product key, for every product with a stored or new probe state. */
  views: Map<string, ProductProbeView>;
  records: Map<string, ProductStateRecord>;
  ops: AnyBulkWriteOperation<IStatusProbeStateDoc>[];
  rows: IStatusProbeResultDoc[];
  probesRun: number;
}

const EGRESS_MODES: readonly ProductMonitoring[] = ['contract', 'static'];

/** Probe keys an alias product mirrors: those of its live sites, never another product's state. */
export function aliasTargets(product: Pick<StatusProductDoc, 'sites'>): string[] {
  const keys = product.sites.filter(site => !site.retiredAt).flatMap(site => site.probeKeys);
  return [...new Set(keys)].filter(key => !key.startsWith(productIntervalKey(''))).sort();
}

function aliasResult(product: StatusProductDoc, states: ReadonlyMap<string, ProbeStateRecord>): ProductProbeResult {
  const mirrored = worstState(aliasTargets(product).map(key => states.get(key)?.state));
  if (mirrored === 'unknown') return { outcome: 'skipped', unknown: true, errorClass: 'alias_target_unknown' };
  return { outcome: mirrored === 'operational' ? 'ok' : mirrored === 'degraded' ? 'degraded' : 'fail', mirrored };
}

/**
 * Listed products whose monitoring mode has a checker; contract and static ones also need an egress
 * target, and alias ones a site probe key to mirror.
 */
export function selectProbedProducts(
  products: readonly StatusProductDoc[],
  checkers: ProductCheckers
): StatusProductDoc[] {
  return products.filter(
    product =>
      product.lifecycle === 'published' &&
      !product.retiredAt &&
      (product.monitoring === 'alias'
        ? aliasTargets(product).length > 0
        : checkers[product.monitoring] !== undefined &&
          (!EGRESS_MODES.includes(product.monitoring) || Boolean(product.egress?.checkUrl)))
  );
}

const OUTCOMES: readonly string[] = ['ok', 'degraded', 'fail', 'skipped'];
const errorName = (error: unknown) => (error instanceof Error ? error.name : 'UnknownError');

/** Rejects with a `TimeoutError` once `ms` pass, so a hung token lookup cannot outlast the tick budget. */
async function withinMs<T>(
  work: Promise<T>,
  ms: number,
  startTimer: (fire: () => void, ms: number) => () => void
): Promise<T> {
  let cancelTimer: (() => void) | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    cancelTimer = startTimer(() => reject(Object.assign(new Error('timed out'), { name: 'TimeoutError' })), ms);
  });
  try {
    return await Promise.race([work, timedOut]);
  } finally {
    cancelTimer?.();
  }
}

async function runOneCheck(
  checker: ProductChecker,
  product: StatusProductDoc,
  ctx: Omit<ProductCheckContext, 'signal'>,
  timeoutMs: number,
  timeoutCapMs: number,
  startTimer: (fire: () => void, ms: number) => () => void
): Promise<ProductProbeResult> {
  const controller = new AbortController();
  let cancelTimer: (() => void) | undefined;
  const timedOut = new Promise<ProductProbeResult>(resolve => {
    cancelTimer = startTimer(() => {
      controller.abort();
      resolve(
        timeoutMs < timeoutCapMs
          ? { outcome: 'skipped', errorClass: 'budget' }
          : { outcome: 'fail', errorClass: 'timeout' }
      );
    }, timeoutMs);
  });
  const running = Promise.resolve().then(() => checker(product, { ...ctx, signal: controller.signal }));
  running.catch(() => undefined);
  try {
    const result: unknown = await Promise.race([running, timedOut]);
    const outcome = (result as { outcome?: unknown } | null)?.outcome;
    return typeof outcome === 'string' && OUTCOMES.includes(outcome)
      ? (result as ProductProbeResult)
      : { outcome: 'fail', errorClass: 'invalid_result' };
  } catch (error) {
    return { outcome: 'fail', errorClass: errorName(error) };
  } finally {
    cancelTimer?.();
  }
}

/** `heldState` is the settled state an `unknown` reading hides, so the next real result steps from it. */
export type ProductStateRecord = ProbeStateRecord & { heldState?: DisplayState };

/** An unknown reading is not a pass or a fail: it shows `unknown` but leaves the counters and settled state alone. */
function unknownRecord(
  previous: ProductStateRecord | null,
  probeKey: string,
  errorClass: string,
  resultAt: Date,
  scheduledAt: Date
): ProductStateRecord {
  const base = settledRecord(previous, probeKey, 'unknown', errorClass, resultAt, scheduledAt);
  if (!previous) return base;
  const heldState = previous.state === 'unknown' ? previous.heldState : previous.state;
  return {
    ...base,
    fails: previous.fails,
    degradeds: previous.degradeds,
    passes: previous.passes,
    ...(heldState === undefined ? {} : { heldState }),
  };
}

/** A state taken without hysteresis: unknown results, and an alias's already-settled mirror. */
function settledRecord(
  previous: ProbeStateRecord | null,
  probeKey: string,
  state: DisplayState,
  errorClass: string | undefined,
  resultAt: Date,
  scheduledAt: Date
): ProbeStateRecord {
  const changed = previous?.state !== state;
  return {
    probeKey,
    componentKey: probeKey,
    state,
    fails: 0,
    degradeds: 0,
    passes: 0,
    lastResultAt: resultAt,
    lastRunScheduledAt: scheduledAt,
    lastChangeAt: changed || !previous ? resultAt : previous.lastChangeAt,
    ...(errorClass === undefined ? {} : { lastErrorClass: errorClass }),
  };
}

function stateFields(record: ProductStateRecord) {
  return {
    probeKey: record.probeKey,
    componentKey: record.componentKey,
    state: record.state,
    fails: record.fails,
    degradeds: record.degradeds,
    passes: record.passes,
    lastResultAt: record.lastResultAt,
    lastChangeAt: record.lastChangeAt,
    ...(record.lastErrorClass === undefined ? {} : { lastErrorClass: record.lastErrorClass }),
    ...(record.heldState === undefined ? {} : { heldState: record.heldState }),
  };
}

const viewOf = (record: ProbeStateRecord): ProductProbeView => ({
  state: record.state,
  lastChangeAt: record.lastChangeAt,
  lastResultAt: record.lastResultAt,
  ...(record.lastErrorClass === undefined ? {} : { lastErrorClass: record.lastErrorClass }),
});

/** Steps a real result from the settled state, not from the `unknown` shown in front of it. */
function stepFromSettled(
  previous: ProductStateRecord | null,
  result: ProbeResult,
  input: StepInput
): ProductStateRecord {
  if (previous?.state !== 'unknown') return stepProbeState(previous, result, input);
  const { heldState, ...rest } = previous;
  return {
    ...stepProbeState({ ...rest, state: heldState ?? 'operational' }, result, input),
    lastChangeAt: input.resultAt,
  };
}

/**
 * Probes the due external products and returns the state writes and result rows; the caller writes them.
 * State lives in StatusProbeState under `product:<key>`, so it never collides with a component probe key.
 */
export async function runProductProbePhase(args: {
  products: readonly StatusProductDoc[];
  states: ReadonlyMap<string, ProductStateRecord>;
  checkers?: ProductCheckers;
  fetch: ProductFetch;
  resolveToken: (credentialRef: string) => Promise<string | null>;
  clock: () => Date;
  startTimer: (fire: () => void, ms: number) => () => void;
  /** Epoch ms after which no product starts. */
  deadline: number;
  /** Per-product cap, in ms. */
  timeoutCapMs: number;
  scheduledAt: Date;
  mode: TickMode;
  warnings: string[];
}): Promise<ProductProbePhaseResult> {
  const { states, clock, scheduledAt, mode, warnings } = args;
  const checkers = args.checkers ?? DEFAULT_PRODUCT_CHECKERS;
  const due = selectProbedProducts(args.products, checkers).filter(
    product =>
      mode === 'manual' ||
      product.monitoring === 'alias' ||
      isProbeDue({ intervalSec: PRODUCT_PROBE_INTERVAL_SEC }, states.get(productIntervalKey(product.key)), scheduledAt)
  );

  const results = await Promise.all(
    due.map(async (product): Promise<ProductProbeResult | null> => {
      const remainingMs = () => Math.min(args.timeoutCapMs, args.deadline - clock().getTime());
      if (product.monitoring === 'alias') return aliasResult(product, states);
      if (remainingMs() <= 0) return null;
      const ref = product.egress?.credentialRef;
      let token: string | null = null;
      if (ref && product.monitoring === 'contract') {
        const lookupMs = remainingMs();
        let budgetCut = false;
        token = await withinMs(args.resolveToken(ref), lookupMs, args.startTimer).catch((error: unknown) => {
          // Cut short by the tick deadline rather than its own cap, the product simply did not run this tick.
          budgetCut = errorName(error) === 'TimeoutError' && lookupMs < args.timeoutCapMs;
          if (!budgetCut) warnings.push(`product_token_unavailable:${product.key}:${errorName(error)}`);
          return null;
        });
        if (budgetCut) return null;
        if (!token) return { outcome: 'skipped', unknown: true, errorClass: 'token_unavailable' };
      }
      const timeoutMs = remainingMs();
      if (timeoutMs <= 0) return null;
      const ctx = { fetch: args.fetch, nowMs: () => clock().getTime(), token };
      return runOneCheck(checkers[product.monitoring]!, product, ctx, timeoutMs, args.timeoutCapMs, args.startTimer);
    })
  );
  const finishedAt = clock();

  const records = new Map<string, ProductStateRecord>();
  const ops: AnyBulkWriteOperation<IStatusProbeStateDoc>[] = [];
  const rows: IStatusProbeResultDoc[] = [];
  let probesRun = 0;
  due.forEach((product, index) => {
    const result = results[index];
    const probeKey = productIntervalKey(product.key);
    if (result === null) {
      warnings.push(`product_not_run:${product.key}:budget_exhausted`);
      return;
    }
    probesRun += 1;
    const previous = states.get(probeKey) ?? null;
    const record: ProductStateRecord = result.mirrored
      ? settledRecord(previous, probeKey, result.mirrored, undefined, finishedAt, scheduledAt)
      : result.unknown && result.errorClass
        ? unknownRecord(previous, probeKey, result.errorClass, finishedAt, scheduledAt)
        : stepFromSettled(previous, result, {
            probeKey,
            componentKey: probeKey,
            failImpact: result.failImpact ?? 'major',
            thresholds: resolveThresholds({
              probe: { key: probeKey, hysteresis: PRODUCT_PROBE_HYSTERESIS },
              manualMode: mode === 'manual',
            }),
            resultAt: finishedAt,
            scheduledAt,
          });
    records.set(probeKey, record);
    if (result.outcome === 'skipped' && result.errorClass === 'budget') {
      warnings.push(`product_skipped:${product.key}:budget`);
    }

    // Child checks follow the latest reading; a result without them clears the old list.
    const fields = { ...stateFields(record), checks: result.checks ?? [] };
    // stepProbeState drops the class on a classless failure, so the stored one must go too.
    const unset = {
      ...(record.heldState === undefined && previous?.heldState !== undefined ? { heldState: 1 as const } : {}),
      ...(record.lastErrorClass === undefined && previous?.lastErrorClass !== undefined
        ? { lastErrorClass: 1 as const }
        : {}),
    };
    ops.push(
      previous
        ? {
            updateOne: {
              filter: { probeKey, lastResultAt: { $not: { $gt: finishedAt } } },
              update: {
                $set: fields,
                $max: { lastRunScheduledAt: record.lastRunScheduledAt },
                ...(Object.keys(unset).length > 0 ? { $unset: unset } : {}),
              },
            },
          }
        : {
            updateOne: {
              filter: { probeKey },
              update: { $setOnInsert: fields, $max: { lastRunScheduledAt: record.lastRunScheduledAt } },
              upsert: true,
            },
          }
    );
    if (result.outcome !== 'skipped' || result.unknown) {
      rows.push({
        probeKey,
        componentKey: probeKey,
        tier: 'admin',
        at: finishedAt,
        scheduledAt,
        outcome: result.outcome,
        ...(result.latencyMs === undefined ? {} : { latencyMs: result.latencyMs }),
        ...(result.statusCode === undefined ? {} : { statusCode: result.statusCode }),
        ...(result.errorClass === undefined ? {} : { errorClass: result.errorClass }),
        ...(result.errorDetail === undefined ? {} : { errorDetail: result.errorDetail.slice(0, 500) }),
        expiresAt: new Date(finishedAt.getTime() + STATUS_PROBE_RESULT_RETENTION_DAYS * DAY_MS),
      });
    }
  });

  const views = new Map<string, ProductProbeView>();
  for (const product of args.products) {
    const probeKey = productIntervalKey(product.key);
    const record = records.get(probeKey) ?? states.get(probeKey);
    if (record) views.set(product.key, viewOf(record));
  }
  return { views, records, ops, rows, probesRun };
}
