import { MAX_INCIDENT_UPDATES, toEpochMs, type StatusIncidentDoc } from '@bike4mind/common/status';
import { StatusIncident } from '@bike4mind/database';
import { SYSTEM_AUTHOR_ID } from './incidents';

/** Without a previous run to bound it, an edge older than this is reported, not posted. */
export const MAINTENANCE_EDGE_WINDOW_MS = 60_000;
const MISSED_LOOKBACK_MS = 24 * 60 * 60 * 1000;

export const MAINTENANCE_UPDATE_IDS = { start: 'u_maintenance_start', end: 'u_maintenance_end' } as const;

type MaintenanceRow = Pick<
  StatusIncidentDoc,
  'publicId' | 'status' | 'plannedMessages' | 'scheduledStartAt' | 'scheduledEndAt' | 'completedEarlyAt' | 'updates'
> & { _id: unknown };

export interface MaintenanceMessageResult {
  posted: number;
  /** Admin-visible notes for messages that were not posted. */
  warnings: string[];
}

interface Edge {
  which: 'start' | 'end';
  at: number;
  body: string;
}

function edgesOf(row: MaintenanceRow): Edge[] {
  const edges: Edge[] = [];
  const start = toEpochMs(row.scheduledStartAt);
  const end = toEpochMs(row.scheduledEndAt);
  if (row.plannedMessages?.start && start !== null)
    edges.push({ which: 'start', at: start, body: row.plannedMessages.start });
  // An early completion is announced by the person who completes it.
  if (row.plannedMessages?.end && end !== null && !row.completedEarlyAt) {
    edges.push({ which: 'end', at: end, body: row.plannedMessages.end });
  }
  return edges;
}

/** `since` is the time up to which an earlier run already handled edges; later ones are posted, whatever their age. */
export async function runMaintenanceMessages(
  now: Date,
  options: { since?: Date | null } = {}
): Promise<MaintenanceMessageResult> {
  const nowMs = now.getTime();
  const sinceMs = options.since?.getTime() ?? null;
  const rows = await StatusIncident.find({
    kind: 'maintenance',
    published: true,
    retracted: { $exists: false },
    cancelledAt: { $exists: false },
    status: { $ne: 'cancelled' },
    plannedMessages: { $exists: true },
    scheduledStartAt: { $lte: now },
    scheduledEndAt: { $gte: new Date(nowMs - MISSED_LOOKBACK_MS) },
  })
    .select('publicId status plannedMessages scheduledStartAt scheduledEndAt completedEarlyAt updates.updateId')
    .lean<MaintenanceRow[]>();

  const result: MaintenanceMessageResult = { posted: 0, warnings: [] };
  for (const row of rows) {
    let updateCount = row.updates.length;
    for (const edge of edgesOf(row)) {
      const updateId = MAINTENANCE_UPDATE_IDS[edge.which];
      if (row.updates.some(update => update.updateId === updateId)) continue;
      const age = nowMs - edge.at;
      if (age < 0 || age > MISSED_LOOKBACK_MS) continue;
      const stale = sinceMs === null ? age > MAINTENANCE_EDGE_WINDOW_MS : edge.at <= sinceMs;
      if (stale) {
        result.warnings.push(`maintenance_message_not_posted:${row.publicId}:${edge.which}`);
        continue;
      }
      if (updateCount >= MAX_INCIDENT_UPDATES) {
        result.warnings.push(`maintenance_message_updates_at_cap:${row.publicId}:${edge.which}`);
        continue;
      }
      const posted = await StatusIncident.updateOne(
        {
          _id: row._id,
          'updates.updateId': { $ne: updateId },
          $expr: { $lt: [{ $size: '$updates' }, MAX_INCIDENT_UPDATES] },
        },
        {
          $push: {
            updates: {
              updateId,
              at: now,
              status: edge.which === 'start' ? 'scheduled' : 'completed',
              body: edge.body,
              authorId: SYSTEM_AUTHOR_ID,
              editHistory: [],
            },
          },
          $inc: { version: 1 },
          ...(edge.which === 'end' && row.status === 'scheduled' ? { $set: { status: 'completed' } } : {}),
        },
        { runValidators: true }
      );
      result.posted += posted.modifiedCount;
      updateCount += posted.modifiedCount;
    }
  }
  return result;
}
