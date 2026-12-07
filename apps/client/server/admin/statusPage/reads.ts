import { NotFoundError } from '@bike4mind/common';
import {
  StatusComponent,
  StatusIncident,
  StatusProbeResult,
  StatusProbeState,
  StatusRunState,
  StatusSnapshot,
  STATUS_RUN_STATE_ID,
  type IStatusProbeResultDoc,
  type IStatusProbeStateDoc,
} from '@bike4mind/database';
import { statusTickMode } from '@bike4mind/server-utils/status/config';
import { createStatusEnvironment } from '@bike4mind/server-utils/status/environment';
import { previewPublicSnapshot } from '@bike4mind/server-utils/status/preview';
import { overridesInForce } from '@bike4mind/server-utils/status/snapshot';
import { recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
import { canSeeSecurityDetail, publishAfterWrite, withoutStorageFields, type StatusRequest } from './shared';

const PROBE_RESULT_ROWS = 50;

/** Counts and freshness for the tab's header: cheap reads only, no probing and no publish. */
export async function getOverview(req: StatusRequest) {
  const now = new Date();
  const live = { retracted: { $exists: false } };
  // Drafts of a security-classified incident are counted only for readers who may see them.
  const draftScope = canSeeSecurityDetail(req) ? {} : { classification: { $ne: 'security' } };
  const [runState, summary, components, overrides, active, drafts, autoDrafts, scheduled] = await Promise.all([
    StatusRunState.findOne({ _id: STATUS_RUN_STATE_ID }).lean(),
    StatusSnapshot.findOne({ key: 'summary.json' })
      .select('seq generatedAt probesAsOf publishedAt publishError')
      .lean<{ seq: number; generatedAt: Date; probesAsOf: Date; publishedAt?: Date; publishError?: string }>(),
    StatusComponent.find({ retiredAt: { $exists: false } })
      .select('visibility monitoring')
      .lean<{ visibility: string; monitoring: string }[]>(),
    overridesInForce(now),
    StatusIncident.countDocuments({
      ...live,
      published: true,
      status: { $in: ['investigating', 'identified', 'monitoring'] },
    }),
    StatusIncident.countDocuments({ ...live, published: false, ...draftScope }),
    StatusIncident.countDocuments({ ...live, published: false, source: 'auto_draft', ...draftScope }),
    StatusIncident.countDocuments({ ...live, published: true, kind: 'maintenance', status: 'scheduled' }),
  ]);
  const tally = (field: 'visibility' | 'monitoring') =>
    components.reduce<Record<string, number>>(
      (counts, row) => ({ ...counts, [row[field]]: (counts[row[field]] ?? 0) + 1 }),
      {}
    );
  return {
    generatedAt: now,
    tickMode: statusTickMode(),
    run: runState
      ? {
          seq: runState.seq,
          probesAsOf: runState.probesAsOf ?? null,
          trigger: runState.lastTrigger ?? null,
          lastFinishedAt: runState.lastFinishedAt ?? null,
          lastError: runState.lastError ?? null,
          probeWarnings: runState.probeWarnings ?? [],
          publishWarnings: runState.publishWarnings ?? [],
        }
      : null,
    published: summary
      ? {
          seq: summary.seq,
          generatedAt: summary.generatedAt,
          publishedAt: summary.publishedAt ?? null,
          error: summary.publishError ?? null,
        }
      : null,
    incidents: { active, drafts, autoDrafts, scheduledMaintenance: scheduled },
    components: { total: components.length, byVisibility: tally('visibility'), byMonitoring: tally('monitoring') },
    overrides: overrides.map(override => withoutStorageFields(override)),
  };
}

const PROBE_KEY = /^[A-Za-z0-9._:-]{1,120}$/;

export async function getProbe(probeKey: string) {
  if (!PROBE_KEY.test(probeKey)) throw new NotFoundError('Probe not found');
  const [state, results] = await Promise.all([
    StatusProbeState.findOne({ probeKey }).lean<IStatusProbeStateDoc>(),
    StatusProbeResult.find({ probeKey }).sort({ at: -1 }).limit(PROBE_RESULT_ROWS).lean<IStatusProbeResultDoc[]>(),
  ]);
  if (!state && results.length === 0) throw new NotFoundError('Probe not found');
  return {
    state: state ? withoutStorageFields(state) : null,
    results: results.map(result => withoutStorageFields(result)),
  };
}

export async function getPreview() {
  const runtime = await createStatusEnvironment().publishRuntime();
  return previewPublicSnapshot(runtime);
}

/** Publishes what is stored now under the publish lease, without probing. The row says who forced it. */
export async function publishSnapshotNow(req: StatusRequest) {
  const result = await publishAfterWrite();
  await recordAdminActionFromRequest(req, {
    action: 'status.snapshot.force_published',
    target: { kind: 'system', id: 'status-page', displayName: 'Status page' },
    summary: result.published ? 'Published the status page now' : 'Tried to publish the status page now',
    details: { published: result.published, ...(result.published ? {} : { error: result.error }) },
  });
  return result;
}
