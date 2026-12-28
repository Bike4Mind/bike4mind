export type FailedAttempt<Usage> = {
  usage: Usage;
  costUsd: number;
  /** The attempt's cost already has its own usage event, so settling it must not record the cost again. */
  costRecorded: boolean;
};

/** What the failed provider attempts of one turn cost, for settling a turn that ends in an error. */
export class AttemptCosts<Usage> {
  private active = false;
  private chars = 0;
  private usd = 0;
  private latest: FailedAttempt<Usage> | undefined;

  start(): void {
    this.active = true;
    this.chars = 0;
  }

  recordStreamed(chars: number): void {
    this.chars += chars;
  }

  /** Ends the running attempt; `null` when it cost nothing. */
  fail(attempt: FailedAttempt<Usage> | null): void {
    this.active = false;
    if (!attempt) return;
    this.usd += attempt.costUsd;
    this.latest = attempt;
  }

  get running(): boolean {
    return this.active;
  }

  get streamedChars(): number {
    return this.chars;
  }

  get totalUsd(): number {
    return this.usd;
  }

  /** The last attempt that cost anything. */
  get last(): FailedAttempt<Usage> | undefined {
    return this.latest;
  }
}
