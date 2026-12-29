import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  isStudioLocalFileId,
  randomUuid,
  studioTimelineFileIds,
  studioTimelineLocalFileIds,
  type ProductionAction,
  type ProductionActionKind,
  type StudioFileMediaKind,
  type StudioTimeline,
  type StudioTimelineReferenceContext,
} from '@bike4mind/common';
import type { ByAspectRatio } from '@shared/clipVariants';
import type { ProductionAsset, ProductionEditorState, ProductionsEditingApi } from '@shared/productions';
import { call, type ProductionsError } from './useProductions';

const FILE_ID = /^[a-f0-9]{24}$/;

/** Every file a timeline plays: Library files and the ones kept only on this computer. */
export const timelineMediaFileIds = (timeline: StudioTimeline): string[] => [
  ...studioTimelineFileIds(timeline),
  ...studioTimelineLocalFileIds(timeline),
];

/**
 * The full production the editor works on. `refresh` re-reads it after an AI action; `version` moves only when the
 * server copy changed, and the editor remounts on it so its drafts start from the new copy. `sync` re-reads it after a
 * director tool call without moving `version`: the editor merges the new copy into drafts that hold no edits, and
 * `syncs` counts the re-reads so previews that were not ready are asked for again.
 */
export function useProductionEditorState(api: Pick<ProductionsEditingApi, 'editor'>, id: string) {
  const [state, setState] = useState<ProductionEditorState | null>(null);
  const [error, setError] = useState<ProductionsError | null>(null);
  const [version, setVersion] = useState(0);
  const [run, setRun] = useState(0);
  const updatedAt = useRef<string | null>(null);
  const [syncs, setSyncs] = useState(0);
  const mounted = useRef(true);
  const syncing = useRef<Promise<void> | null>(null);
  const syncAgain = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    let live = true;
    setError(null);
    void call(() => api.editor({ id })).then(result => {
      if (!live) return;
      if (result.ok) {
        updatedAt.current = result.value.updatedAt;
        setState(result.value);
      } else setError(result.error);
    });
    return () => {
      live = false;
    };
  }, [api, id, run]);

  const refresh = useCallback(async () => {
    const result = await call(() => api.editor({ id }));
    if (result.ok && result.value.updatedAt !== updatedAt.current) {
      updatedAt.current = result.value.updatedAt;
      setState(result.value);
      setVersion(v => v + 1);
    }
  }, [api, id]);

  // Calls that land while one is reading fold into one more read, so a burst of tool results costs two reads.
  const sync = useCallback((): Promise<void> => {
    if (syncing.current) {
      syncAgain.current = true;
      return syncing.current;
    }
    const run = (async () => {
      do {
        syncAgain.current = false;
        const result = await call(() => api.editor({ id }));
        if (!mounted.current) return;
        if (result.ok && result.value.updatedAt !== updatedAt.current) {
          updatedAt.current = result.value.updatedAt;
          setState(result.value);
        }
        setSyncs(v => v + 1);
      } while (syncAgain.current);
    })().finally(() => {
      syncing.current = null;
    });
    syncing.current = run;
    return run;
  }, [api, id]);

  return { state, error, version, syncs, refresh, sync, retry: () => setRun(v => v + 1) };
}

/**
 * Cache Library lookups for this mount. Recheck kept local media whenever the editor refreshes.
 */
export function useProductionAssets(
  api: Pick<ProductionsEditingApi, 'asset'>,
  fileIds: readonly string[],
  generation = 0,
  /** The production whose kept local files are asked for; local ids are skipped without it. */
  productionId?: string
): ReadonlyMap<string, ProductionAsset> {
  const [assets, setAssets] = useState<ReadonlyMap<string, ProductionAsset>>(new Map());
  const requested = useRef(new Map<string, number>());
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  const key = fileIds.join(',');
  useEffect(() => {
    for (const fileId of key ? key.split(',') : []) {
      const local = isStudioLocalFileId(fileId);
      if (!(FILE_ID.test(fileId) || (local && productionId))) continue;
      const requestGeneration = local ? generation : 0;
      if (requested.current.get(fileId) === requestGeneration) continue;
      requested.current.set(fileId, requestGeneration);
      void call(() => api.asset(local ? { fileId, productionId } : { fileId })).then(result => {
        if (requested.current.get(fileId) !== requestGeneration) return;
        if (!result.ok) {
          requested.current.delete(fileId);
          return;
        }
        if (live.current) setAssets(current => new Map(current).set(fileId, result.value));
      });
    }
  }, [api, key, generation, productionId]);
  return assets;
}

/** What the preview and tracks need of a Library file a clip references. */
export type TimelineFile = {
  id: string;
  fileName: string;
  mediaKind: StudioFileMediaKind;
  /** Absent while the file is still loading, scanning, or cannot be previewed. */
  url: string | undefined;
  /** Kept only on the computer that made it; with no url, it is not on this one. */
  localOnly?: boolean;
  /** URLs of the clip laid out for other aspect ratios. */
  variants?: ByAspectRatio<string>;
};

/**
 * The timeline's files and the validator context. Source durations are learned from the media itself (FabFiles do
 * not store one) and feed the shared validator's trim check.
 */
export function useTimelineFiles(timeline: StudioTimeline, assets: ReadonlyMap<string, ProductionAsset>) {
  const [durationsMs, setDurationsMs] = useState<ReadonlyMap<string, number>>(new Map());
  const fileIds = useMemo(() => timelineMediaFileIds(timeline).join(','), [timeline]);

  const files = useMemo(() => {
    const map = new Map<string, TimelineFile>();
    for (const id of fileIds ? fileIds.split(',') : []) {
      const asset = assets.get(id);
      if (asset) {
        map.set(id, {
          id,
          fileName: asset.fileName,
          mediaKind: asset.mediaKind,
          url: asset.url ?? undefined,
          ...(asset.localOnly ? { localOnly: true } : {}),
          ...(asset.variants ? { variants: asset.variants } : {}),
        });
      }
    }
    return map;
  }, [fileIds, assets]);

  const reportDuration = useCallback((fileId: string, durationMs: number) => {
    if (!Number.isFinite(durationMs) || durationMs <= 0) return;
    setDurationsMs(previous => {
      if (previous.get(fileId) === Math.round(durationMs)) return previous;
      return new Map(previous).set(fileId, Math.round(durationMs));
    });
  }, []);

  const context = useMemo<StudioTimelineReferenceContext>(
    () => ({
      fileKinds: new Map([...files.values()].map(file => [file.id, file.mediaKind])),
      sourceDurationsMs: durationsMs,
    }),
    [files, durationsMs]
  );

  return { files, context, reportDuration };
}

// Each call waits on the jobs server-side for a while, so this covers a clip that renders for several minutes.
export const MAX_ACTION_CALLS = 20;
export const ACTION_RESUME_DELAY_MS = 2_000;

const DONE_MESSAGE: Record<ProductionActionKind, string> = {
  regenerate_shot: 'New take added to the shot.',
  animate_shot: 'Shot animated.',
  regenerate_voiceover: 'Voiceover regenerated.',
  change_music: 'Music changed.',
  add_sound_effects: 'Sound effects added.',
};

export type ActionOutcome = { kind: 'done' | 'pending' | 'error'; message: string };

export type ProductionActions = {
  running: ProductionAction | null;
  outcome: ActionOutcome | null;
  run: (action: ProductionAction) => Promise<void>;
};

const actionKey = (action: ProductionAction): string =>
  'shotId' in action ? `${action.kind}:${action.shotId}` : action.kind;

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Runs one-click AI actions, calling again while the server answers `pending`, and re-reads the production after each
 * call so new takes, clips and tracks land without a reload. An unfinished action keeps its run id, so running it
 * again attaches to its jobs instead of paying again.
 */
export function useProductionActions(
  api: Pick<ProductionsEditingApi, 'action'>,
  id: string,
  afterCall: () => Promise<unknown>
): ProductionActions {
  const [running, setRunning] = useState<ProductionAction | null>(null);
  const [outcome, setOutcome] = useState<ActionOutcome | null>(null);
  const busy = useRef(false);
  const runs = useRef(new Map<string, string>());
  const live = useRef(true);
  const afterCallRef = useRef(afterCall);
  useEffect(() => {
    afterCallRef.current = afterCall;
  });
  useEffect(
    () => () => {
      live.current = false;
    },
    []
  );

  const run = useCallback(
    async (action: ProductionAction) => {
      if (busy.current) return;
      busy.current = true;
      setRunning(action);
      setOutcome(null);
      const key = actionKey(action);
      const runId = runs.current.get(key) ?? randomUuid();
      runs.current.set(key, runId);
      try {
        for (let attempt = 0; attempt < MAX_ACTION_CALLS; attempt++) {
          if (attempt > 0) await sleep(ACTION_RESUME_DELAY_MS);
          if (!live.current) return;
          const result = await call(() => api.action({ id, action, runId }));
          await afterCallRef.current();
          if (!live.current) return;
          if (!result.ok) {
            setOutcome({
              kind: 'error',
              message: `${result.error.message} Run it again to pick up where it left off.`,
            });
            return;
          }
          if (result.value.status === 'done') {
            runs.current.delete(key);
            setOutcome({ kind: 'done', message: result.value.message ?? DONE_MESSAGE[action.kind] });
            return;
          }
        }
        setOutcome({
          kind: 'pending',
          message: 'Still generating. Run the action again in a minute to pick up the result.',
        });
      } finally {
        busy.current = false;
        if (live.current) setRunning(null);
      }
    },
    [api, id]
  );

  return useMemo(() => ({ running, outcome, run }), [running, outcome, run]);
}
