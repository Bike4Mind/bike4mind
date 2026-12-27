/** Runs at most `running` tasks at once and holds `queued` more in line. */
export class TownSlots {
  private inFlight = 0;
  private readonly line: (() => void)[] = [];

  constructor(
    private readonly running: number,
    private readonly queued: number
  ) {}

  /** What the task returned, or null, without starting it, when the line is full. */
  async run<T>(task: () => Promise<T>): Promise<T | null> {
    if (this.inFlight < this.running) this.inFlight += 1;
    else if (this.line.length >= this.queued) return null;
    else await new Promise<void>(resolve => this.line.push(resolve));
    try {
      return await task();
    } finally {
      // The slot passes straight to the next in line, so the count never dips below what is running.
      const next = this.line.shift();
      if (next) next();
      else this.inFlight -= 1;
    }
  }
}
