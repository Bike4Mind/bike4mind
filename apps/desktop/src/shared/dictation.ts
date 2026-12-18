import { z } from 'zod';

/**
 * Dictation: the composer's mic button records in the renderer and main transcribes the audio
 * through the public `/api/v1/transcriptions` contract as the signed-in user (the renderer never
 * holds a token). Recorded audio crosses IPC once, as bytes, and is never written to disk.
 */

/** The only container the recorder produces (Opus in WebM). */
export const DICTATION_MIME_TYPE = 'audio/webm';

/** The upload cap of the transcription contract; one byte more is refused by storage. */
export const DICTATION_MAX_BYTES = 25 * 1024 * 1024;

/**
 * A recording ends by itself here. The server stops waiting on the speech provider after 45 s, so
 * the cap is only safe for compressed audio and a long recording can still come back as a failure.
 */
export const DICTATION_MAX_SECONDS = 5 * 60;

/** Where the OS stands on letting this app use the microphone. */
export type MicAccess = 'granted' | 'denied';

export const transcribeRequestSchema = z
  .object({
    audio: z
      .instanceof(Uint8Array)
      .refine(bytes => bytes.byteLength >= 1 && bytes.byteLength <= DICTATION_MAX_BYTES, 'audio size out of range'),
  })
  .strict();
export type TranscribeRequest = z.infer<typeof transcribeRequestSchema>;

export type TranscribeFailure = 'no-credits' | 'failed';

export type TranscribeResult = { ok: true; text: string } | { ok: false; reason: TranscribeFailure };

export interface DictationApi {
  /**
   * Ask the OS for microphone access (the macOS prompt shows on first use) and report where it
   * stands. Never rejects.
   */
  requestAccess(): Promise<MicAccess>;
  /** Open the OS page where the microphone is allowed. No-op where there is none. */
  openSettings(): Promise<void>;
  /** Transcribe one recording as the signed-in user. Never rejects. */
  transcribe(request: TranscribeRequest): Promise<TranscribeResult>;
}
