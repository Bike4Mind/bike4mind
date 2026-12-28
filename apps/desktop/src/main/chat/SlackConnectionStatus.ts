import type { AuthenticatedApiClient } from '@bike4mind/client-auth';
import { SlackConnectionStatusResponseSchema } from '@bike4mind/common/slack/userLink';

const STATUS_PATH = '/api/slack/connection-status';
const STATUS_TIMEOUT_MS = 10_000;

/** Short, so connecting or disconnecting Slack on the web reaches the tool list within a turn or two (ms). */
const FRESH_MS = 60_000;

export interface SlackConnectionStatusDeps {
  getApiClient: () => AuthenticatedApiClient | null;
  /** The signed-in account on its server; null when signed out. */
  getAccountKey: () => string | null;
  logger: { debug(message: string): void };
  now?: () => number;
}

/**
 * Whether the signed-in user's Slack is connected, which decides if a turn is offered the Slack
 * tools: the same status that gates them in chat and agent mode. `connected()` answers from the
 * last known value and asks again in the background once it is stale, so a turn never waits on it.
 * Answers are kept per account, so one person's connection never offers the tools to another.
 */
export class SlackConnectionStatus {
  private readonly known = new Map<string, boolean>();
  private readonly checkedAt = new Map<string, number>();
  private readonly inFlight = new Map<string, Promise<void>>();

  constructor(private readonly deps: SlackConnectionStatusDeps) {}

  connected(): boolean {
    this.refreshIfStale();
    const account = this.deps.getAccountKey();
    return account !== null && (this.known.get(account) ?? false);
  }

  /** Run on every auth change, so the first turn after launch, sign-in or a switch has the answer. */
  refreshIfStale(): void {
    const account = this.deps.getAccountKey();
    if (!account) return;
    const checked = this.checkedAt.get(account);
    if (checked === undefined || this.now() - checked >= FRESH_MS) void this.refresh();
  }

  /** Ask the server for the signed-in account. Never throws. */
  refresh(): Promise<void> {
    const account = this.deps.getAccountKey();
    const api = this.deps.getApiClient();
    if (!account || !api) return Promise.resolve();
    const running = this.inFlight.get(account);
    if (running) return running;
    const asking = this.ask(account, api).finally(() => this.inFlight.delete(account));
    this.inFlight.set(account, asking);
    return asking;
  }

  private async ask(account: string, api: AuthenticatedApiClient): Promise<void> {
    this.checkedAt.set(account, this.now());
    try {
      const body = await api.get<unknown>(STATUS_PATH, { timeout: STATUS_TIMEOUT_MS });
      const parsed = SlackConnectionStatusResponseSchema.safeParse(body);
      // The account may have changed while the request was out; its answer belongs to whoever asked.
      if (this.deps.getAccountKey() !== account) return;
      this.known.set(account, parsed.success && parsed.data.status === 'connected');
    } catch {
      this.deps.logger.debug('CHAT: Slack connection status lookup failed, keeping the last known value');
    }
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }
}
