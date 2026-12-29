import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  StudioTimelineSchema,
  validateStudioTimeline,
  type StudioTimeline,
  type StudioTimelineIssue,
  type StudioTimelineReferenceContext,
} from '@bike4mind/common';
import type { ProductionsResult } from '@shared/productions';
import { call } from './useProductions';

export const SAVE_DEBOUNCE_MS = 800;

/** A shared-validator issue, or a spec field the schema itself rejects (an empty caption, a negative time). */
export type TimelineEditorIssue = Omit<StudioTimelineIssue, 'code'> & {
  code: StudioTimelineIssue['code'] | 'invalid_spec';
};

export type AutosaveStatus =
  | { kind: 'saved' }
  | { kind: 'pending' }
  | { kind: 'saving' }
  | { kind: 'invalid'; issues: TimelineEditorIssue[] }
  | { kind: 'error'; message: string };

/** The spec's own checks, then the shared rules: the same two passes the server runs before it stores a timeline. */
export const timelineIssues = (
  timeline: StudioTimeline,
  context: StudioTimelineReferenceContext = {}
): TimelineEditorIssue[] => {
  const parsed = StudioTimelineSchema.safeParse(timeline);
  if (!parsed.success) {
    return parsed.error.issues.map(issue => ({
      code: 'invalid_spec' as const,
      path: issue.path.filter((key): key is string | number => typeof key !== 'symbol'),
      message: issue.message,
    }));
  }
  return validateStudioTimeline(parsed.data, context);
};

type AutosaveOptions = {
  /** Nothing is sent, not even on unmount (an AI action is changing the production). */
  paused?: boolean;
  /** The draft is not fit to send (it has validation issues); it waits until fixed. */
  blocked?: boolean;
  /** A save sent on the way out failed; the editor is gone, so the caller says so elsewhere. */
  onExitError?: (message: string) => void;
};

/**
 * Saves `draft` a short pause after it stops changing. Saves go out one at a time, so an older draft never lands after
 * a newer one. A draft whose save failed is not retried until it changes, so an outage cannot loop. A dirty draft is
 * sent once more as the editor unmounts. `stored` is the value as loaded, so an untouched draft never saves; when it
 * changes while the draft holds no edits, it becomes the new saved baseline (the caller swaps the draft to match).
 */
export function useAutosave<T>(
  draft: T,
  stored: T,
  send: (value: T) => Promise<ProductionsResult<unknown>>,
  { paused = false, blocked = false, onExitError }: AutosaveOptions = {}
) {
  const [savedJson, setSavedJson] = useState(() => JSON.stringify(stored));
  const [failed, setFailed] = useState<{ json: string; message: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const draftJson = useMemo(() => JSON.stringify(draft), [draft]);
  const isDirty = draftJson !== savedJson;
  const isFailedDraft = failed?.json === draftJson;
  const canSave = !paused && !blocked && isDirty && !isFailedDraft;

  const storedJson = useMemo(() => JSON.stringify(stored), [stored]);
  const baseline = useRef(storedJson);
  useEffect(() => {
    if (baseline.current === storedJson) return;
    baseline.current = storedJson;
    if (isDirty) return;
    setSavedJson(storedJson);
    setFailed(null);
  }, [storedJson, isDirty]);

  const sendRef = useRef(send);
  const onExitErrorRef = useRef(onExitError);
  useEffect(() => {
    sendRef.current = send;
    onExitErrorRef.current = onExitError;
  });

  const queueRef = useRef<Promise<unknown>>(Promise.resolve());
  const enqueue = useCallback((value: T) => {
    const run = queueRef.current.then(() => call(() => sendRef.current(value)));
    queueRef.current = run;
    return run;
  }, []);

  useEffect(() => {
    if (!canSave || saving) return;
    const handle = setTimeout(() => {
      setSaving(true);
      void enqueue(draft).then(result => {
        setSaving(false);
        if (result.ok) {
          setSavedJson(draftJson);
          setFailed(null);
        } else setFailed({ json: draftJson, message: result.error.message });
      });
    }, SAVE_DEBOUNCE_MS);
    return () => clearTimeout(handle);
  }, [canSave, saving, draft, draftJson, enqueue]);

  const exitSaveRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    exitSaveRef.current =
      !paused && !blocked && isDirty
        ? () =>
            void enqueue(draft).then(result => {
              if (!result.ok) onExitErrorRef.current?.(`Your last edit was not saved: ${result.error.message}`);
            })
        : null;
  }, [paused, blocked, isDirty, draft, enqueue]);
  useEffect(() => () => exitSaveRef.current?.(), []);

  const status: AutosaveStatus = saving
    ? { kind: 'saving' }
    : isFailedDraft && failed
      ? { kind: 'error', message: failed.message }
      : isDirty
        ? { kind: 'pending' }
        : { kind: 'saved' };
  return { status, isDirty };
}

/** useAutosave for the timeline: an invalid draft is shown with its issues and waits until it is fixed. */
export function useTimelineAutosave(
  draft: StudioTimeline,
  stored: StudioTimeline,
  context: StudioTimelineReferenceContext,
  send: (timeline: StudioTimeline) => Promise<ProductionsResult<unknown>>,
  options: Omit<AutosaveOptions, 'blocked'> = {}
) {
  const issues = useMemo(() => timelineIssues(draft, context), [draft, context]);
  const autosave = useAutosave(draft, stored, send, { ...options, blocked: issues.length > 0 });
  // Locked and untouched, the issues are in what someone else is writing: the user has nothing to fix.
  const theirs = options.paused && !autosave.isDirty;
  const status: AutosaveStatus = issues.length > 0 && !theirs ? { kind: 'invalid', issues } : autosave.status;
  return { status, issues, isDirty: autosave.isDirty, unsaveable: autosave.isDirty && issues.length > 0 };
}
