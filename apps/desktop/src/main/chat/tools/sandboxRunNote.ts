import { sandboxDenialRecord } from './sandboxDenialRecord';
import type { DenialWatch, FinishOptions, SandboxDenial } from './sandboxDenials';
import { isHarmlessDenial, looksLikeSandboxFailure, sandboxFailureNote } from './sandboxRouting';

/**
 * Used only when no marker can be sent (see sandboxDenials.ts): reports normally arrive before the exit does, and
 * output that reads like a denial waits longer for one.
 */
const DENIAL_SETTLE_MS = 25;
const DENIAL_EXPECTED_MS = 250;

export type RunIdentity = { chatId: string | undefined; command: string; cwd: string };

/** A successful run does not wait; a failed one waits for the marker that says its reports are in. */
export function denialWait(
  outcome: { exitCode: number | null; stdout: string; stderr: string },
  onLate?: (denial: SandboxDenial) => void
): FinishOptions {
  if (outcome.exitCode === 0) return { waitMs: 0 };
  const fallback = looksLikeSandboxFailure(outcome)
    ? { waitMs: DENIAL_EXPECTED_MS, untilDenial: true }
    : { waitMs: DENIAL_SETTLE_MS };
  return { ...fallback, untilMarker: true, onLate };
}

/** Real denials are recorded for the chat; one reported after the result goes into the chat's next tool result. */
export async function sandboxRunNote(
  outcome: { exitCode: number | null; stdout: string; stderr: string },
  watch: DenialWatch | null,
  { chatId, command, cwd }: RunIdentity
): Promise<string | null> {
  const onLate =
    chatId === undefined
      ? undefined
      : (denial: SandboxDenial) => {
          if (!isHarmlessDenial(denial)) sandboxDenialRecord.recordLate(chatId, command, cwd, denial);
        };
  const denials = watch ? await watch.finish(denialWait(outcome, onLate)) : null;
  if (chatId !== undefined && denials && outcome.exitCode !== 0) {
    sandboxDenialRecord.record(
      chatId,
      command,
      cwd,
      denials.filter(denial => !isHarmlessDenial(denial))
    );
  }
  return sandboxFailureNote(outcome, denials);
}
