import { useCallback, useEffect, useRef, useState } from 'react';
import { DICTATION_MAX_BYTES, DICTATION_MAX_SECONDS, DICTATION_MIME_TYPE } from '@shared/dictation';
import type { DictationProblem } from './dictation';

export type DictationState =
  | { kind: 'idle' }
  | { kind: 'recording'; seconds: number }
  | { kind: 'transcribing' }
  | { kind: 'error'; problem: DictationProblem };

export interface Dictation {
  state: DictationState;
  /** Start recording; signed out, open sign-in instead and record nothing. */
  start: () => void;
  /** Stop recording and transcribe it. */
  insert: () => void;
  /** Stop recording and throw the audio away. */
  cancel: () => void;
  dismissError: () => void;
  openSettings: () => void;
}

interface Capture {
  recorder: MediaRecorder;
  stream: MediaStream;
  chunks: Blob[];
  timer: number | undefined;
  startedAt: number;
  /** The value of `epoch` it started under: a capture from an earlier one is abandoned. */
  epoch: number;
  discard: boolean;
}

const RECORDER_TYPES = ['audio/webm;codecs=opus', DICTATION_MIME_TYPE];
const TICK_MS = 250;

function release(capture: Capture): void {
  window.clearInterval(capture.timer);
  capture.stream.getTracks().forEach(track => track.stop());
}

/**
 * The dictation state machine: ask the OS for the microphone, record, then hand the audio to main to
 * transcribe. The transcript goes to `onTranscript` and is never sent. `scope` (the conversation) and
 * `disabled` abandon whatever is in flight when they change, so a transcript cannot land in a draft
 * it was not dictated into.
 */
export function useDictation({
  scope,
  disabled,
  signedIn,
  online,
  onTranscript,
}: {
  scope: string | null;
  disabled: boolean;
  signedIn: boolean;
  online: boolean;
  onTranscript: (text: string) => void;
}): Dictation {
  const [state, setState] = useState<DictationState>({ kind: 'idle' });
  const capture = useRef<Capture | null>(null);
  const starting = useRef(false);
  const transcribing = useRef(false);
  const epoch = useRef(0);
  const transcript = useRef(onTranscript);
  transcript.current = onTranscript;

  const finish = useCallback(async (done: Capture) => {
    release(done);
    if (capture.current === done) capture.current = null;
    if (done.discard || done.epoch !== epoch.current) return;

    const recording = new Blob(done.chunks, { type: DICTATION_MIME_TYPE });
    if (recording.size === 0) return setState({ kind: 'error', problem: 'nothing-heard' });
    if (recording.size > DICTATION_MAX_BYTES) return setState({ kind: 'error', problem: 'transcription-failed' });

    transcribing.current = true;
    try {
      const result = await window.b4m.dictation.transcribe({ audio: new Uint8Array(await recording.arrayBuffer()) });
      if (done.epoch !== epoch.current) return;
      if (!result.ok) {
        return setState({
          kind: 'error',
          problem: result.reason === 'no-credits' ? 'no-credits' : 'transcription-failed',
        });
      }
      if (result.text.trim() === '') return setState({ kind: 'error', problem: 'nothing-heard' });
      setState({ kind: 'idle' });
      transcript.current(result.text);
    } catch {
      if (done.epoch === epoch.current) setState({ kind: 'error', problem: 'transcription-failed' });
    } finally {
      // An abandoned call must not clear the flag of a newer transcription (see the cleanup below).
      if (done.epoch === epoch.current) transcribing.current = false;
    }
  }, []);

  /** End the recording: `discard` drops the audio, otherwise `finish` transcribes it. */
  const stop = useCallback(
    (discard: boolean) => {
      const active = capture.current;
      if (!active) return;
      active.discard = discard;
      window.clearInterval(active.timer);
      setState(discard ? { kind: 'idle' } : { kind: 'transcribing' });
      if (active.recorder.state === 'inactive') void finish(active);
      else active.recorder.stop();
    },
    [finish]
  );

  const start = useCallback(() => {
    if (!signedIn) {
      void window.b4m.auth.signIn();
      return;
    }
    if (disabled || !online || starting.current || transcribing.current || capture.current) return;

    starting.current = true;
    const startedUnder = epoch.current;
    setState({ kind: 'idle' });
    void (async () => {
      let stream: MediaStream | null = null;
      const fail = (problem: DictationProblem) => {
        if (startedUnder === epoch.current) setState({ kind: 'error', problem });
      };
      try {
        if ((await window.b4m.dictation.requestAccess()) === 'denied') return fail('permission-denied');
        try {
          stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        } catch (error) {
          const refused = error instanceof DOMException && ['NotAllowedError', 'SecurityError'].includes(error.name);
          return fail(refused ? 'permission-denied' : 'no-microphone');
        }
        if (startedUnder !== epoch.current) return;

        const type = RECORDER_TYPES.find(candidate => MediaRecorder.isTypeSupported(candidate));
        const recorder = new MediaRecorder(stream, type ? { mimeType: type } : undefined);
        const next: Capture = {
          recorder,
          stream,
          chunks: [],
          timer: undefined,
          startedAt: Date.now(),
          epoch: startedUnder,
          discard: false,
        };
        recorder.ondataavailable = event => {
          if (event.data.size > 0) next.chunks.push(event.data);
        };
        recorder.onstop = () => void finish(next);
        // Before the timer and the capture are recorded, so a throw leaves the stream to the finally below.
        recorder.start();
        next.timer = window.setInterval(() => {
          const seconds = Math.floor((Date.now() - next.startedAt) / 1000);
          if (seconds >= DICTATION_MAX_SECONDS) return stop(false);
          setState(current =>
            current.kind === 'recording' && current.seconds === seconds ? current : { kind: 'recording', seconds }
          );
        }, TICK_MS);
        capture.current = next;
        stream = null;
        setState({ kind: 'recording', seconds: 0 });
      } catch {
        fail('no-microphone');
      } finally {
        stream?.getTracks().forEach(track => track.stop());
        starting.current = false;
      }
    })();
  }, [signedIn, disabled, online, finish, stop]);

  useEffect(
    () => () => {
      epoch.current += 1;
      transcribing.current = false;
      const active = capture.current;
      if (active) {
        active.discard = true;
        if (active.recorder.state !== 'inactive') active.recorder.stop();
        release(active);
        capture.current = null;
      }
      setState({ kind: 'idle' });
    },
    [scope, disabled]
  );

  const insert = useCallback(() => stop(false), [stop]);
  const cancel = useCallback(() => stop(true), [stop]);
  const dismissError = useCallback(() => setState({ kind: 'idle' }), []);
  const openSettings = useCallback(() => void window.b4m.dictation.openSettings(), []);

  return { state, start, insert, cancel, dismissError, openSettings };
}
