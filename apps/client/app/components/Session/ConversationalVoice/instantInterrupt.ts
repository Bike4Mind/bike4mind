// @elevenlabs/client (1.14.x, WebSocket) sends every audio chunk straight to playback, including chunks
// of a reply the caller already talked over, and each one restores full volume; on an interruption it
// only fades the queued audio out over 2 s. This plays audio from onAudio instead, which the SDK
// filters by the interruption id, and drops the queue at once. It reaches into the SDK's private
// output (platform/web/output.js); when that shape is not there, the SDK is left as it is.

interface WorkletPort {
  postMessage: (message: { type: string }) => void;
}

interface PrivateOutput {
  playAudio: (chunk: ArrayBuffer) => void;
  interrupt: (resetDuration?: number) => void;
  worklet: { port: WorkletPort };
}

function isPrivateOutput(value: unknown): value is PrivateOutput {
  if (typeof value !== 'object' || value === null) return false;
  const output = value as Partial<PrivateOutput>;
  return (
    typeof output.playAudio === 'function' &&
    typeof output.interrupt === 'function' &&
    typeof output.worklet?.port?.postMessage === 'function'
  );
}

function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

export interface InstantInterrupt {
  /** Pass as the session's onAudio; it plays nothing until install() succeeds. */
  onAudio: (base64Audio: string) => void;
  /** Takes over playback on a started conversation; false leaves the SDK's own playback. */
  install: (conversation: unknown) => boolean;
}

export function createInstantInterrupt(): InstantInterrupt {
  let play: ((chunk: ArrayBuffer) => void) | null = null;
  return {
    onAudio: base64Audio => {
      if (play && base64Audio) play(base64ToArrayBuffer(base64Audio));
    },
    install: conversation => {
      const output = (conversation as { output?: unknown } | null)?.output;
      if (!isPrivateOutput(output)) return false;
      play = output.playAudio.bind(output);
      output.playAudio = () => {};
      // The worklet empties its queue on clearInterrupted only while flagged interrupted.
      output.interrupt = () => {
        output.worklet.port.postMessage({ type: 'interrupt' });
        output.worklet.port.postMessage({ type: 'clearInterrupted' });
      };
      return true;
    },
  };
}
