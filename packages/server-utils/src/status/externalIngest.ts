import {
  StatusExternalTransition,
  StatusRunState,
  STATUS_EXTERNAL_TRANSITION_RETENTION_DAYS,
  STATUS_RUN_STATE_ID,
  type IStatusRunStateDoc,
} from '@bike4mind/database';
import { daysTouchedByExternalImport } from './dirtyDays';
import { EXTERNAL_STALE_AFTER_MS, readExternalReachability, type ExternalReachability } from './probes/externalInput';
import type { ExternalCheckFile } from './registry';

const DAY_MS = 86_400_000;

export interface ExternalIngestResult {
  reading: ExternalReachability;
  inserted: { at: Date; state: ExternalReachability }[];
  /** Seconds since the watcher last wrote; null when there is no readable file. */
  ageSeconds: number | null;
  warnings: string[];
}

const parseDate = (value: unknown): Date | null => {
  if (typeof value !== 'string') return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms) : null;
};

/** When the reading began: the watcher's `since` for up/down, and the moment it went stale for unknown. */
function transitionAt(file: ExternalCheckFile | null, reading: ExternalReachability, now: Date): Date {
  const checkedAt = parseDate(file?.checkedAt);
  if (reading === 'unknown') return checkedAt ? new Date(checkedAt.getTime() + EXTERNAL_STALE_AFTER_MS) : now;
  return parseDate(file?.since) ?? checkedAt ?? now;
}

/** Seconds since the watcher last wrote; null when there is no file or it carries no valid checkedAt. */
export function externalCheckAgeSeconds(file: ExternalCheckFile | null, now: Date): number | null {
  const checkedAt = parseDate(file?.checkedAt);
  return checkedAt ? Math.max(0, Math.round((now.getTime() - checkedAt.getTime()) / 1000)) : null;
}

/**
 * Records the watcher's reading as a StatusExternalTransition when it differs from the latest one, and
 * marks the days it changes for rollup. Idempotent per (state, at), so concurrent ticks insert one row.
 */
export async function ingestExternalReading(file: ExternalCheckFile | null, now: Date): Promise<ExternalIngestResult> {
  const warnings: string[] = [];
  const reading = readExternalReachability(file, now.getTime());
  const checkedAt = parseDate(file?.checkedAt);
  const ageSeconds = externalCheckAgeSeconds(file, now);

  const [latest, runState] = await Promise.all([
    StatusExternalTransition.findOne({}).sort({ at: -1 }).lean(),
    StatusRunState.findById(STATUS_RUN_STATE_ID)
      .select('lastExternalSeq')
      .lean<Pick<IStatusRunStateDoc, 'lastExternalSeq'>>(),
  ]);

  const seq = typeof file?.seq === 'number' && Number.isFinite(file.seq) ? file.seq : null;
  const previousSeq = runState?.lastExternalSeq;
  // Accepted anyway: the watcher restarts at 1 when its file is lost, and staleness already rejects a replayed file.
  if (seq !== null && previousSeq !== undefined && seq < previousSeq) warnings.push('external_seq_regressed');

  const inserted: ExternalIngestResult['inserted'] = [];
  const firstReadingIsUnknown = !latest && reading === 'unknown';
  if (latest?.state !== reading && !firstReadingIsUnknown) {
    // Kept after the latest row so it stays the newest, and never in the future.
    const floorMs = latest ? latest.at.getTime() + 1 : -Infinity;
    const at = new Date(Math.min(now.getTime(), Math.max(floorMs, transitionAt(file, reading, now).getTime())));
    const sourceKey = `${reading}:${at.toISOString()}`;
    const result = await StatusExternalTransition.updateOne(
      { sourceKey },
      {
        $setOnInsert: {
          at,
          state: reading,
          sourceKey,
          expiresAt: new Date(at.getTime() + STATUS_EXTERNAL_TRANSITION_RETENTION_DAYS * DAY_MS),
        },
      },
      { upsert: true, runValidators: true }
    );
    if (result.upsertedCount > 0) inserted.push({ at, state: reading });
  }

  const dirtyDays = daysTouchedByExternalImport(inserted, now);
  const since = parseDate(file?.since);
  await StatusRunState.updateOne(
    { _id: STATUS_RUN_STATE_ID },
    {
      $set: {
        externalReading: {
          state: reading,
          ...(seq === null ? {} : { seq }),
          ...(since ? { since } : {}),
          ...(checkedAt ? { checkedAt } : {}),
          readAt: now,
        },
        ...(seq === null ? {} : { lastExternalSeq: seq }),
      },
      ...(dirtyDays.length > 0 ? { $addToSet: { dirtyDays: { $each: dirtyDays } } } : {}),
    },
    { runValidators: true }
  );

  return { reading, inserted, ageSeconds, warnings };
}
