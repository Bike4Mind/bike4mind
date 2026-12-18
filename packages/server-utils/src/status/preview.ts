import { StatusRunState, StatusSnapshot, STATUS_RUN_STATE_ID } from '@bike4mind/database';
import { isS3OnlyKind, type PublicFile } from './publish/types';
import { buildSnapshot, loadSnapshotInputs, projectionInputFor, type PublishRuntime } from './snapshot';

export type PreviewChange = 'new' | 'changed' | 'unchanged';

export interface PreviewFile {
  key: string;
  kind: PublicFile['kind'];
  change: PreviewChange;
  body: string;
}

export interface StatusPreview {
  generatedAt: Date;
  files: PreviewFile[];
  deleteKeys: string[];
  warnings: string[];
}

// Timestamps and the sequence number differ on every build, so only the content decides whether a file changed.
const VOLATILE_KEYS = new Set(['generatedAt', 'updated_at', 'seq']);
const stable = (json: string): string =>
  JSON.stringify(JSON.parse(json), (key, value) => (VOLATILE_KEYS.has(key) ? undefined : value));

/** The files a publish would write now, each compared with the stored copy. Reads only: no lease, no write. */
export async function previewPublicSnapshot(runtime: PublishRuntime): Promise<StatusPreview> {
  const now = runtime.clock();
  const runState = await StatusRunState.findOne({ _id: STATUS_RUN_STATE_ID }).lean();
  const inputs = await loadSnapshotInputs({
    now,
    probes: runtime.probes,
    scope: { full: true, since: new Date(0) },
  });
  const built = buildSnapshot(
    projectionInputFor(
      runtime,
      {
        seq: runState?.seq ?? 0,
        probesAsOf: runState?.probesAsOf,
        lastTrigger: runState?.lastTrigger,
        breakglassAppliedSeq: runState?.breakglassAppliedSeq ?? 0,
        externalIgnoredUntil: runState?.externalIgnoredUntil,
      },
      now,
      inputs
    ),
    inputs.retractedIds,
    runtime.page
  );
  const shown = built.batch.files.filter(file => !isS3OnlyKind(file.kind));
  const stored = await StatusSnapshot.find({ key: { $in: shown.map(file => file.key) } })
    .select('key body')
    .lean<{ key: string; body: string }[]>();
  const storedByKey = new Map(stored.map(doc => [doc.key, doc.body]));
  const files = shown.map<PreviewFile>(file => {
    const body = JSON.stringify(file.data);
    const previous = storedByKey.get(file.key);
    const change: PreviewChange =
      previous === undefined ? 'new' : stable(previous) === stable(body) ? 'unchanged' : 'changed';
    return { key: file.key, kind: file.kind, change, body };
  });
  return { generatedAt: now, files, deleteKeys: built.batch.deleteKeys, warnings: built.warnings };
}
