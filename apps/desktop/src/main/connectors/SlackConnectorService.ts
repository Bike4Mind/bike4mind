import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { AuthenticatedApiClient, AuthLogger } from '@bike4mind/client-auth';
import {
  SlackConnectionStatusResponseSchema,
  type SlackConnectionStatusResponse,
  type SlackDesktopLinkComplete,
  type SlackDesktopLinkStart,
} from '@bike4mind/common/slack/userLink';
import type { SlackConnectorError, SlackConnectorState, SlackConnectorStatus } from '@shared/connectors';
import { listenForSlack, type SlackAnswer, type SlackLoopback, type SlackOutcome } from './slackLoopback';

const STATUS_PATH = '/api/slack/connection-status';
const START_PATH = '/api/slack/oauth/user-link/desktop/start';
const COMPLETE_PATH = '/api/slack/oauth/user-link/desktop/complete';
const DISCONNECT_PATH = '/api/slack/oauth/user-link/disconnect';

/** How long the row says it is waiting before it offers to try again (ms). */
export const SLACK_WAIT_MS = 2 * 60_000;
/** How long a page already open in the browser can still finish: the life of the server's state (ms). */
export const SLACK_ATTEMPT_LIFE_MS = 10 * 60_000;

const NOT_LINKED: SlackConnectionStatusResponse = {
  status: 'not_connected',
  workspaceName: null,
  toolCount: 0,
  tools: [],
  workspaceDomain: null,
  displayName: null,
  connectedAt: null,
  connectable: true,
};

const startAnswerSchema = z.object({ redirectUrl: z.string() });
const errorAnswerSchema = z.object({ response: z.object({ data: z.object({ error: z.string() }) }) });

type Api = Pick<AuthenticatedApiClient, 'get' | 'post'>;
type ConnectFailure = SlackConnectorError | 'not-set-up';

interface Attempt {
  verifier: string;
  state: string | null;
  url: string | null;
  timedOut: boolean;
  /** Slack was already connected when it began, so a status of `connected` does not mean it is done. */
  reconnecting: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

export interface SlackConnectorDeps {
  /** The signed-in account and server, or null when nobody is. */
  scopeKey(): string | null;
  /** Bound to the account signed in now: it refuses to send once that changes. */
  api(): Api | null;
  openExternal(url: string): Promise<void>;
  onChanged(state: SlackConnectorState): void;
  logger: Pick<AuthLogger, 'warn'>;
}

/** Slack's approval page and nothing else; the server's answer decides what the browser opens. */
function slackPage(raw: string): { url: string; state: string } {
  const url = new URL(raw);
  const state = url.searchParams.get('state');
  if (url.origin !== 'https://slack.com' || url.username || url.password || !state) {
    throw new Error('Not a Slack address');
  }
  return { url: url.toString(), state };
}

/** Why the server refused, from its own error code. Anything unrecognized is a plain failure. */
function failureOf(error: unknown): ConnectFailure {
  const answer = errorAnswerSchema.safeParse(error);
  switch (answer.success ? answer.data.response.data.error : '') {
    case 'already_linked':
      return 'already-linked';
    case 'workspace_not_connected':
      return 'workspace-not-installed';
    case 'no_oauth_configured':
      return 'not-set-up';
    case 'access_denied':
      return 'cancelled';
    default:
      return 'failed';
  }
}

/** The error's own name. Its message can carry a request, which holds the code. */
const nameOf = (error: unknown) => (error instanceof Error ? error.name : 'unknown');

/**
 * The account's Slack link: what the server says about it, and the one connect in progress.
 *
 * Connect opens Slack in the browser and listens on a loopback port for the answer. The verifier made
 * here is what lets the server tie the answer to this app, and the session-bound client is what ties
 * it to the account that asked. The code goes straight to the server, which keeps the Slack token.
 */
export class SlackConnectorService {
  private scope: string | null;
  private link: SlackConnectionStatusResponse | null = null;
  private error: SlackConnectorError | null = null;
  private attempt: Attempt | null = null;
  private reading: { epoch: number; done: Promise<void> } | null = null;
  private disconnecting: Promise<boolean> | null = null;
  /** Bumped whenever the link is changed, so a status read that began before does not undo it. */
  private epoch = 0;
  private asked = false;
  private readonly loopbacks = new Map<SlackLoopback, ReturnType<typeof setTimeout>>();

  constructor(private readonly deps: SlackConnectorDeps) {
    this.scope = deps.scopeKey();
  }

  getState(): SlackConnectorState {
    const status = this.status();
    const { link } = this;
    return {
      status,
      error: status === 'waiting' ? null : this.error,
      workspaceName: link?.workspaceName ?? null,
      workspaceDomain: link?.workspaceDomain ?? null,
      displayName: link?.displayName ?? null,
      connectedAt: link?.connectedAt ?? null,
      tools: link?.tools ?? [],
    };
  }

  private status(): SlackConnectorStatus {
    if (this.scope === null) return 'signed-out';
    if (this.attempt && !this.attempt.timedOut) return 'waiting';
    if (!this.link) return this.error ? 'not-connected' : 'checking';
    if (this.link.status === 'connected') return 'connected';
    if (this.error === 'workspace-not-installed' || this.link.status === 'workspace_not_installed') {
      return 'workspace-not-installed';
    }
    if (!this.link.connectable) return 'not-set-up';
    return this.link.status === 'needs_reconnect' ? 'needs-reconnect' : 'not-connected';
  }

  /** Follow the signed-in account: a connect or answer that belongs to another one is dropped. */
  scopeChanged(): void {
    const next = this.deps.scopeKey();
    if (next !== this.scope) {
      this.scope = next;
      this.endAttempt();
      this.link = null;
      this.error = null;
      this.epoch += 1;
      this.disconnecting = null;
      this.publish();
    }
    if (next !== null && this.asked && !this.link) void this.refresh();
  }

  refresh(): Promise<void> {
    this.asked = true;
    if (this.scope === null) return Promise.resolve();
    if (this.reading?.epoch === this.epoch) return this.reading.done;
    const reading = { epoch: this.epoch, done: this.read(this.epoch) };
    this.reading = reading;
    void reading.done.finally(() => {
      if (this.reading === reading) this.reading = null;
    });
    return reading.done;
  }

  private async read(epoch: number): Promise<void> {
    if (!this.link && this.error === 'check-failed') {
      this.error = null;
      this.publish();
    }
    try {
      const link = await this.fetchLink();
      if (epoch !== this.epoch) return;
      const linkedNow = link.status === 'connected' && this.link?.status !== 'connected';
      this.link = link;
      if (this.error === 'check-failed') this.error = null;
      // Linked from the web app, or by a completion whose answer was lost on the way back.
      if (linkedNow && !this.attempt?.reconnecting) {
        this.endAttempt();
        this.error = null;
      }
    } catch (error) {
      if (epoch !== this.epoch) return;
      this.deps.logger.warn(`SLACK: could not read the connection status: ${nameOf(error)}`);
      if (this.link) return;
      this.error ??= 'check-failed';
    }
    this.publish();
  }

  private async fetchLink(): Promise<SlackConnectionStatusResponse> {
    const api = this.deps.api();
    if (!api) throw new Error('No session');
    return SlackConnectionStatusResponseSchema.parse(await api.get<unknown>(STATUS_PATH));
  }

  async connect(): Promise<void> {
    if (this.scope === null || (this.attempt && !this.attempt.timedOut)) return;
    this.endAttempt();
    const attempt: Attempt = {
      verifier: randomBytes(32).toString('base64url'),
      state: null,
      url: null,
      timedOut: false,
      reconnecting: this.link?.status === 'connected',
      timer: null,
    };
    this.attempt = attempt;
    this.error = null;
    this.publish();

    let loopback: SlackLoopback | null = null;
    try {
      // A disconnect still on its way would undo the link this is about to make.
      if (this.disconnecting) {
        await this.disconnecting;
        attempt.reconnecting = this.link?.status === 'connected';
      }
      if (this.attempt !== attempt) return;
      const api = this.deps.api();
      if (!api) throw new Error('No session');
      const opened = await listenForSlack({
        expectedState: () => attempt.state,
        onAnswer: answer => this.finish(attempt, api, answer),
      });
      loopback = opened;
      // Kept after a cancel too, so a page still open in the browser gets a plain answer.
      this.loopbacks.set(
        opened,
        setTimeout(() => this.closeLoopback(opened, attempt), SLACK_ATTEMPT_LIFE_MS)
      );
      if (this.attempt !== attempt) return;
      const started = startAnswerSchema.parse(
        await api.post<unknown>(START_PATH, {
          port: opened.port,
          codeChallenge: createHash('sha256').update(attempt.verifier).digest('base64url'),
        } satisfies SlackDesktopLinkStart)
      );
      if (this.attempt !== attempt) return;
      const page = slackPage(started.redirectUrl);
      attempt.url = page.url;
      attempt.state = page.state;
      attempt.timer = setTimeout(() => this.timeOut(attempt), SLACK_WAIT_MS);
      await this.deps.openExternal(page.url);
    } catch (error) {
      if (loopback) this.closeLoopback(loopback);
      if (this.attempt !== attempt) return;
      this.deps.logger.warn(`SLACK: could not start connecting: ${nameOf(error)}`);
      this.fail(failureOf(error));
    }
  }

  async reopen(): Promise<void> {
    const url = this.attempt?.url;
    if (!url || this.attempt?.timedOut) return;
    await this.deps
      .openExternal(url)
      .catch((error: unknown) => this.deps.logger.warn(`SLACK: could not open the browser: ${nameOf(error)}`));
  }

  cancel(): void {
    if (!this.attempt) return;
    this.endAttempt();
    this.publish();
  }

  disconnect(): Promise<boolean> {
    if (this.scope === null || !this.link) return Promise.resolve(false);
    this.disconnecting ??= this.runDisconnect(this.link);
    return this.disconnecting;
  }

  private async runDisconnect(before: SlackConnectionStatusResponse): Promise<boolean> {
    const { scope } = this;
    this.endAttempt();
    this.epoch += 1;
    this.link = { ...NOT_LINKED, connectable: before.connectable };
    this.error = null;
    this.publish();
    let gone = false;
    try {
      const api = this.deps.api();
      if (!api) throw new Error('No session');
      await api.post(DISCONNECT_PATH);
      gone = true;
    } catch (error) {
      this.deps.logger.warn(`SLACK: could not disconnect: ${nameOf(error)}`);
    }
    if (scope !== this.scope) return false;
    this.disconnecting = null;
    this.epoch += 1;
    if (!gone) {
      this.link = before;
      this.error = 'disconnect-failed';
      this.publish();
    }
    // Also after a failure: the answer may have been lost, not the request.
    void this.refresh();
    return gone;
  }

  dispose(): void {
    this.endAttempt();
    for (const loopback of [...this.loopbacks.keys()]) this.closeLoopback(loopback);
  }

  private async finish(attempt: Attempt, api: Api, answer: SlackAnswer): Promise<SlackOutcome> {
    if (this.attempt !== attempt || !attempt.state) return 'stopped';
    if (attempt.timer) clearTimeout(attempt.timer);
    // An answer after the row gave up still counts.
    attempt.timedOut = false;
    this.error = null;
    this.publish();

    if ('error' in answer) {
      const cancelled = answer.error === 'access_denied';
      this.fail(cancelled ? 'cancelled' : 'failed');
      return cancelled ? 'cancelled' : 'failed';
    }

    const { scope } = this;
    try {
      await api.post(COMPLETE_PATH, {
        code: answer.code,
        state: attempt.state,
        codeVerifier: attempt.verifier,
      } satisfies SlackDesktopLinkComplete);
    } catch (error) {
      this.deps.logger.warn(`SLACK: could not finish connecting: ${nameOf(error)}`);
      if (scope !== this.scope) return 'stopped';
      if (this.attempt === attempt) this.fail(failureOf(error));
      void this.refresh();
      return 'failed';
    }
    if (scope !== this.scope) return 'stopped';

    this.epoch += 1;
    const epoch = this.epoch;
    // The link is made even if this read fails; the next focus fills in the names.
    const link = await this.fetchLink().catch(() => ({ ...NOT_LINKED, status: 'connected' as const }));
    if (epoch !== this.epoch) return 'linked';
    if (this.attempt === attempt) this.endAttempt();
    this.link = link;
    this.publish();
    return 'linked';
  }

  private fail(failure: ConnectFailure): void {
    this.endAttempt();
    if (failure === 'not-set-up') this.link = { ...(this.link ?? NOT_LINKED), connectable: false };
    else this.error = failure;
    this.publish();
  }

  private timeOut(attempt: Attempt): void {
    if (this.attempt !== attempt) return;
    attempt.timedOut = true;
    this.error = 'timed-out';
    this.publish();
    void this.refresh();
  }

  private endAttempt(): void {
    if (this.attempt?.timer) clearTimeout(this.attempt.timer);
    this.attempt = null;
  }

  private closeLoopback(loopback: SlackLoopback, attempt?: Attempt): void {
    clearTimeout(this.loopbacks.get(loopback));
    this.loopbacks.delete(loopback);
    loopback.close();
    if (attempt && this.attempt === attempt) this.endAttempt();
  }

  private publish(): void {
    this.deps.onChanged(this.getState());
  }
}
