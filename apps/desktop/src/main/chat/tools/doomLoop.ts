/** How many identical calls in a row make a loop. Matches opencode's threshold. */
export const THRESHOLD = 3;

/** Inputs that only describe a call to the user (see shellApproval), so rewording one is not a new call. */
const DISPLAY_ONLY_INPUTS: Record<string, readonly string[]> = {
  bash_execute: ['description'],
  bash_background: ['description'],
};

type RecentCall = { signature: string; succeeded: boolean };

function signatureOf(tool: string, input: Record<string, unknown>): string {
  const ignored = Object.hasOwn(DISPLAY_ONLY_INPUTS, tool) ? DISPLAY_ONLY_INPUTS[tool] : [];
  const compared = Object.fromEntries(Object.entries(input).filter(([key]) => !ignored.includes(key)));
  return `${tool}\x00${JSON.stringify(compared)}`;
}

/**
 * Remembers the last few tool calls of each conversation, so the same call made again and again
 * can be noticed. Calls match on the tool and its exact input, as opencode's processor does,
 * less any input that is display only. A repeat whose previous run succeeded is progress (an
 * edit applied, a command that exited 0), so only a repeat after a failed or unsettled run is a loop.
 */
export class DoomLoopTracker {
  private readonly recent = new Map<string, RecentCall[]>();

  /**
   * Records a call and says whether it is the third identical one in a row while the one before
   * it did not succeed (failed, or has not reported a result yet).
   */
  record(sessionId: string, tool: string, input: Record<string, unknown>): boolean {
    const signature = signatureOf(tool, input);
    const calls = [...(this.recent.get(sessionId) ?? []), { signature, succeeded: false }].slice(-THRESHOLD);
    this.recent.set(sessionId, calls);
    const previous = calls[calls.length - 2];
    return calls.length === THRESHOLD && calls.every(call => call.signature === signature) && !previous?.succeeded;
  }

  /** Notes how the latest unsettled run of this call ended; see ChatService's tool runner. */
  settle(sessionId: string, tool: string, input: Record<string, unknown>, succeeded: boolean): void {
    if (!succeeded) return;
    const signature = signatureOf(tool, input);
    const calls = this.recent.get(sessionId) ?? [];
    const latest = calls.findLast(call => call.signature === signature && !call.succeeded);
    if (latest) latest.succeeded = true;
  }

  forget(sessionId: string): void {
    this.recent.delete(sessionId);
  }
}
