/** Denied cards in one turn that stop the judge deciding for the rest of it. */
export const JUDGE_BREAKER_DENIALS = 2;
/**
 * Judge allows in one turn past which it stops deciding. Every call that reaches the judge has an
 * effect (scanner-safe calls run before it without a model), so a long run of them is worth a look.
 */
export const JUDGE_BREAKER_ALLOWS = 20;

type Turn = { epoch: number; denials: number; allows: number; batches: Set<string> };

/**
 * When the approval judge stops deciding for the rest of a turn: the user has denied
 * JUDGE_BREAKER_DENIALS cards, or the judge has allowed more than JUDGE_BREAKER_ALLOWS calls.
 * A turn is a chat's epoch (its count of user messages), so the next user message resets it. Only
 * the current epoch of each chat is kept.
 */
export class JudgeBreaker {
  private readonly turns = new Map<string, Turn>();

  tripped(sessionId: string, epoch: number): boolean {
    const turn = this.current(sessionId, epoch);
    return !!turn && (turn.denials >= JUDGE_BREAKER_DENIALS || turn.allows > JUDGE_BREAKER_ALLOWS);
  }

  /**
   * `batch` names one click on a batched card that denied several calls at once; the calls it
   * denied count as a single denial, since the user said no once.
   */
  recordDenial(sessionId: string, epoch: number, batch?: string): void {
    const turn = this.turnFor(sessionId, epoch);
    if (batch !== undefined) {
      if (turn.batches.has(batch)) return;
      turn.batches.add(batch);
    }
    turn.denials += 1;
  }

  recordAllow(sessionId: string, epoch: number): void {
    this.turnFor(sessionId, epoch).allows += 1;
  }

  forget(sessionId: string): void {
    this.turns.delete(sessionId);
  }

  private current(sessionId: string, epoch: number): Turn | undefined {
    const turn = this.turns.get(sessionId);
    return turn?.epoch === epoch ? turn : undefined;
  }

  private turnFor(sessionId: string, epoch: number): Turn {
    const existing = this.current(sessionId, epoch);
    if (existing) return existing;
    const fresh: Turn = { epoch, denials: 0, allows: 0, batches: new Set() };
    this.turns.set(sessionId, fresh);
    return fresh;
  }
}
