import type { Types } from 'mongoose';
import type { ComponentMonitoring, DisplayState } from '@bike4mind/common/status';
import {
  StatusComponentInterval,
  STATUS_INTERVAL_RETENTION_DAYS,
  type IStatusComponentIntervalDoc,
} from '@bike4mind/database';
import { INTERVAL_GAP_SECONDS } from './uptime';

const DAY_MS = 24 * 60 * 60 * 1000;

export interface OpenInterval {
  state: DisplayState;
  lastConfirmedAt: Date;
}

export type IntervalAction =
  | { type: 'open'; state: DisplayState; at: Date }
  | { type: 'extend'; at: Date }
  | { type: 'change'; state: DisplayState; at: Date }
  | { type: 'gap'; state: DisplayState; closeAt: Date; at: Date };

/**
 * `extend` bumps lastConfirmedAt; `change` closes the open interval at `at` and opens a new one; `gap`
 * closes it at lastConfirmedAt + 150 s and opens a new one at `at` even when the state is unchanged.
 */
export function decideIntervalAction(open: OpenInterval | null, state: DisplayState, now: Date): IntervalAction {
  if (!open) return { type: 'open', state, at: now };
  const silentMs = now.getTime() - open.lastConfirmedAt.getTime();
  if (silentMs > INTERVAL_GAP_SECONDS * 1000) {
    return {
      type: 'gap',
      state,
      closeAt: new Date(open.lastConfirmedAt.getTime() + INTERVAL_GAP_SECONDS * 1000),
      at: now,
    };
  }
  if (open.state === state) return { type: 'extend', at: now };
  return { type: 'change', state, at: now };
}

export function intervalExpiresAt(lastInEffect: Date): Date {
  return new Date(lastInEffect.getTime() + STATUS_INTERVAL_RETENTION_DAYS * DAY_MS);
}

export interface IntervalTickEntry {
  componentKey: string;
  monitoring: ComponentMonitoring;
  /** Raw automatic state: no pins, suppressions or maintenance applied. */
  state: DisplayState;
}

export interface IntervalTickResult {
  recorded: number;
  opened: number;
  extended: number;
  changed: number;
  gaps: number;
}

function newInterval(componentKey: string, state: DisplayState, from: Date): IStatusComponentIntervalDoc {
  return { componentKey, state, from, to: null, lastConfirmedAt: from, expiresAt: intervalExpiresAt(from) };
}

/** Applies one tick to the stored intervals. Only probed components record. */
export async function recordComponentIntervals(
  entries: readonly IntervalTickEntry[],
  now: Date
): Promise<IntervalTickResult> {
  const probed = entries.filter(entry => entry.monitoring === 'probed');
  const result: IntervalTickResult = { recorded: probed.length, opened: 0, extended: 0, changed: 0, gaps: 0 };
  if (probed.length === 0) return result;

  const openRows = await StatusComponentInterval.find({
    componentKey: { $in: probed.map(entry => entry.componentKey) },
    to: null,
  })
    .sort({ from: -1 })
    .lean<(IStatusComponentIntervalDoc & { _id: Types.ObjectId })[]>();
  const latestOpen = new Map<string, (typeof openRows)[number]>();
  const strayOpen: typeof openRows = [];
  for (const row of openRows) {
    if (latestOpen.has(row.componentKey)) strayOpen.push(row);
    else latestOpen.set(row.componentKey, row);
  }

  const operations: Parameters<typeof StatusComponentInterval.bulkWrite>[0] = [];
  const closeOpen = (row: (typeof openRows)[number], to: Date) =>
    operations.push({
      updateOne: { filter: { _id: row._id, to: null }, update: { $set: { to, expiresAt: intervalExpiresAt(to) } } },
    });

  // A second open interval for one component can only be a leftover; close it where it was last seen.
  for (const row of strayOpen) {
    closeOpen(row, new Date(Math.min(row.lastConfirmedAt.getTime() + INTERVAL_GAP_SECONDS * 1000, now.getTime())));
  }

  for (const entry of probed) {
    const row = latestOpen.get(entry.componentKey) ?? null;
    const action = decideIntervalAction(row, entry.state, now);
    if (action.type === 'open') {
      result.opened += 1;
    } else if (action.type === 'extend') {
      result.extended += 1;
      operations.push({
        updateOne: {
          filter: { _id: row!._id, to: null },
          update: { $set: { lastConfirmedAt: action.at, expiresAt: intervalExpiresAt(action.at) } },
        },
      });
      continue;
    } else if (action.type === 'change') {
      result.changed += 1;
      closeOpen(row!, action.at);
    } else {
      result.gaps += 1;
      closeOpen(row!, action.closeAt);
    }
    operations.push({ insertOne: { document: newInterval(entry.componentKey, action.state, action.at) } });
  }

  if (operations.length > 0) await StatusComponentInterval.bulkWrite(operations, { ordered: true });
  return result;
}
