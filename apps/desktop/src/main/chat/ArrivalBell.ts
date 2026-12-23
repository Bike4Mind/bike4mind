/**
 * Tells a blocking tool call that a message the running turn can take has been queued.
 *
 * Edge-triggered and latched: one ring per eligible enqueue, and the ring stays set until the turn
 * takes its arrivals (ChatService.takeArrivals re-arms it), so a wait that starts after the ring
 * still ends at once. Never derived from "the queue is non-empty": an entry the turn cannot take
 * mid-turn must not keep cutting waits short. Read by bash_output's wait_seconds.
 */
export class ArrivalBell {
  private readonly controllers = new Map<string, AbortController>();

  /** The current arm's signal; aborted once a message for this session has rung. */
  signal(sessionId: string): AbortSignal {
    return this.controller(sessionId).signal;
  }

  ring(sessionId: string): void {
    this.controller(sessionId).abort();
  }

  /** A fresh, unrung arm. Waits holding the old signal keep the state they saw. */
  rearm(sessionId: string): void {
    this.controllers.set(sessionId, new AbortController());
  }

  forget(sessionId: string): void {
    this.controllers.delete(sessionId);
  }

  private controller(sessionId: string): AbortController {
    let controller = this.controllers.get(sessionId);
    if (!controller) {
      controller = new AbortController();
      this.controllers.set(sessionId, controller);
    }
    return controller;
  }
}
