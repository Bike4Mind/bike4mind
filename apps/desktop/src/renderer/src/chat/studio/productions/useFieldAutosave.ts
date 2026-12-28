import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import type { ProductionDetail, ProductionsResult } from '@shared/productions';
import { call } from './useProductions';

export const FIELD_AUTOSAVE_DELAY_MS = 600;

export type FieldSaveStatus =
  { kind: 'saved' } | { kind: 'pending' } | { kind: 'saving' } | { kind: 'error'; message: string };

/**
 * A local draft of one production field (brief or brand kit) that saves itself shortly after the last edit; the
 * PATCH replaces the field whole. Saves are queued, so an older draft never lands after a newer one. A failed draft
 * is not retried until it changes; on unmount an unsent draft gets one last send. Mirrors web Studio's
 * useFieldAutosave (apps/client/app/components/Studio/productions/useFieldAutosave.ts).
 */
export function useFieldAutosave<Value>(
  initial: Value,
  send: (value: Value) => Promise<ProductionsResult<ProductionDetail>>,
  /** Nothing is sent, not even on unmount: the director is changing the production. */
  paused = false
): {
  value: Value;
  set: Dispatch<SetStateAction<Value>>;
  status: FieldSaveStatus;
  /** Sends a pending edit now and waits for it; resolves to why it was not saved, else null. */
  flush: () => Promise<string | null>;
} {
  const [value, setValue] = useState<Value>(initial);
  const [saved, setSaved] = useState<Value>(initial);
  const [failure, setFailure] = useState<{ value: Value; message: string } | null>(null);
  const [savingCount, setSavingCount] = useState(0);
  const sendRef = useRef(send);
  const sentRef = useRef<Value | null>(null);
  const queueRef = useRef<Promise<ProductionsResult<ProductionDetail> | null>>(Promise.resolve(null));

  useEffect(() => {
    sendRef.current = send;
  });

  const enqueue = useCallback((next: Value) => {
    sentRef.current = next;
    const run = queueRef.current.then(() => call(() => sendRef.current(next)));
    queueRef.current = run;
    return run;
  }, []);

  // Reverting to the saved value still needs a write if a different value is already queued.
  const isDirty = value !== saved || (sentRef.current !== null && value !== sentRef.current);
  const isFailedDraft = failure !== null && failure.value === value;

  useEffect(() => {
    if (paused || !isDirty || isFailedDraft || value === sentRef.current) return;
    const timer = setTimeout(() => {
      setSavingCount(count => count + 1);
      void enqueue(value).then(result => {
        if (result.ok) setSaved(value);
        else {
          if (sentRef.current === value) sentRef.current = null;
          setFailure({ value, message: result.error.message });
        }
        setSavingCount(count => count - 1);
      });
    }, FIELD_AUTOSAVE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [paused, isDirty, isFailedDraft, value, enqueue]);

  const exitSaveRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    exitSaveRef.current =
      !paused && isDirty && !isFailedDraft && value !== sentRef.current ? () => void enqueue(value) : null;
  });
  useEffect(() => () => exitSaveRef.current?.(), []);

  const flushRef = useRef<() => Promise<string | null>>(async () => null);
  useEffect(() => {
    flushRef.current = async () => {
      const unsent = !paused && isDirty && value !== sentRef.current;
      const result = await (unsent ? enqueue(value) : queueRef.current);
      if (!isDirty) return null;
      if (result && !result.ok) {
        if (sentRef.current === value) sentRef.current = null;
        setFailure({ value, message: result.error.message });
        return result.error.message;
      }
      if (unsent) setSaved(value);
      return null;
    };
  });
  const flush = useCallback(() => flushRef.current(), []);

  const status: FieldSaveStatus =
    isFailedDraft && failure
      ? { kind: 'error', message: failure.message }
      : savingCount > 0
        ? { kind: 'saving' }
        : isDirty
          ? { kind: 'pending' }
          : { kind: 'saved' };

  return { value, set: setValue, status, flush };
}
