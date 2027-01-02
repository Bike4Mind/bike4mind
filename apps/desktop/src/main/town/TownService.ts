import { createHash, randomUUID } from 'node:crypto';
import { isAxiosError } from 'axios';
import { NotAuthenticatedError, SessionRevokedError, type AuthenticatedApiClient } from '@bike4mind/client-auth';
import {
  TOWN_SCHEME,
  townExternalUrlSchema,
  type TownAvailability,
  type TownPage,
  type TownPrepared,
  type TownResponse,
} from '@shared/town';
import type { TownBundle, TownBundleStore, TownFileRead } from './TownBundleStore';
import { TownPortraits } from './TownPortraits';
import { TownRelay } from './TownRelay';

const PROBE_PATH = '/api/premium-tavern/quests';
const PROBE_TIMEOUT_MS = 30_000;

type TownApiClient = Pick<AuthenticatedApiClient, 'get' | 'getAxiosInstance'>;

export interface TownServiceDeps {
  /** The signed-in account and server, or null when signed out. */
  scopeKey(): string | null;
  api(): TownApiClient | null;
  serverUrl(): string;
  store: Pick<TownBundleStore, 'peek' | 'load' | 'readFile'>;
  openExternal(url: string): Promise<void>;
  /** For addresses outside the signed-in server; it adds nothing of the session's. */
  fetch(url: string, init: RequestInit): Promise<Response>;
}

export type ActiveTownPage = { page: TownPage; bundle: TownBundle; serverUrl: string };

const SIGNED_OUT: TownPrepared = {
  ok: false,
  kind: 'signed-out',
  error: 'You are signed out. Sign in again to open the Town.',
};
const NOT_PREPARED: TownResponse = { ok: false, status: 401, error: 'This Town page is no longer open.' };

/** Availability, verified page and requests for the current desktop sign-in. */
export class TownService {
  private available = false;
  private probe: Promise<TownAvailability> | null = null;
  private active: ActiveTownPage | null = null;
  /** The last offer the user was asked about: the only one they can have agreed to. */
  private offeredId: string | null = null;
  private session = new AbortController();
  private lastScope: string | null;
  private readonly relay = new TownRelay(() => {
    const api = this.deps.api();
    return api && { api, signal: this.session.signal };
  });

  private readonly portraits = new TownPortraits(
    () => (this.deps.scopeKey() ? this.session.signal : null),
    (url, init) => this.deps.fetch(url, init)
  );

  constructor(private readonly deps: TownServiceDeps) {
    this.lastScope = deps.scopeKey();
  }

  async availability(): Promise<TownAvailability> {
    const api = this.deps.api();
    const { signal } = this.session;
    if (!this.lastScope || !api || signal.aborted) return 'signed-out';
    if (this.available) return 'available';
    if (this.probe) {
      const value = await this.probe;
      return signal.aborted ? 'signed-out' : value;
    }

    const probe = this.checkAvailability(api, this.deps.serverUrl(), signal);
    this.probe = probe;
    try {
      const value = await probe;
      if (signal.aborted) return 'signed-out';
      this.available = value === 'available';
      return value;
    } finally {
      if (this.probe === probe) this.probe = null;
    }
  }

  private async checkAvailability(
    api: TownApiClient,
    serverUrl: string,
    signal: AbortSignal
  ): Promise<TownAvailability> {
    try {
      await api.get(PROBE_PATH, { timeout: PROBE_TIMEOUT_MS, signal, maxRedirects: 0 });
    } catch (error) {
      if (error instanceof NotAuthenticatedError || error instanceof SessionRevokedError) return 'signed-out';
      const status = isAxiosError(error) ? error.response?.status : undefined;
      return status === undefined || status === 408 || status === 429 || status >= 500 ? 'unreachable' : 'unavailable';
    }
    if (signal.aborted) return 'signed-out';
    const published = await this.deps.store.peek(serverUrl, signal);
    switch (published.status) {
      case 'ok':
      case 'needs-update':
        return 'available';
      case 'absent':
        return 'unavailable';
      case 'unreachable':
        return 'unreachable';
    }
  }

  prepare(): Promise<TownPrepared> {
    return this.open();
  }

  /** An id that was not offered is no agreement, so it opens what is on disk or asks. */
  download(offerId: unknown): Promise<TownPrepared> {
    return this.open(typeof offerId === 'string' && offerId === this.offeredId ? offerId : undefined);
  }

  private async open(agreedId?: string): Promise<TownPrepared> {
    const scope = this.lastScope;
    const { signal } = this.session;
    if (!scope || signal.aborted) return SIGNED_OUT;
    const availability = await this.availability();
    if (signal.aborted || availability === 'signed-out') return SIGNED_OUT;
    if (availability !== 'available') {
      return {
        ok: false,
        kind: 'failed',
        error:
          availability === 'unavailable' ? 'This server does not offer the Town.' : 'The server could not be reached.',
      };
    }
    const serverUrl = this.deps.serverUrl();
    const load = await this.deps.store
      .load(serverUrl, signal, agreedId)
      .catch(() => ({ status: 'unreachable' as const }));
    if (signal.aborted) return SIGNED_OUT;
    if (load.status === 'needs-update') {
      return { ok: false, kind: 'needs-update', error: 'The Town needs a newer version of this app.' };
    }
    if (load.status === 'ask') {
      this.offeredId = load.offer.id;
      return { ok: false, kind: 'ask', offer: load.offer };
    }
    // The cached page is still there, but it is not what the user asked for.
    const notReplaced = agreedId !== undefined && load.status === 'ok' && load.bundle.id !== agreedId && !load.update;
    if (load.status !== 'ok' || notReplaced) {
      return {
        ok: false,
        kind: 'failed',
        error:
          load.status === 'absent'
            ? 'This server does not have the Town right now.'
            : 'The Town could not be downloaded. Check your connection and try again.',
      };
    }

    const page = this.active?.page ?? pageFor(scope);
    this.active = { page, bundle: load.bundle, serverUrl };
    this.offeredId = load.update?.id ?? null;
    return { ok: true, page, ...(load.update ? { update: load.update } : {}) };
  }

  isCurrentView(viewId: unknown): viewId is string {
    return this.active !== null && this.active.page.viewId === viewId;
  }

  request(viewId: unknown, raw: unknown): Promise<TownResponse> {
    return this.isCurrentView(viewId) ? this.relay.request(raw) : Promise.resolve(NOT_PREPARED);
  }

  portrait(viewId: unknown, raw: unknown): Promise<string | null> {
    return this.isCurrentView(viewId) ? this.portraits.portrait(raw) : Promise.resolve(null);
  }

  async openExternal(viewId: unknown, raw: unknown): Promise<void> {
    if (!this.isCurrentView(viewId)) return;
    const url = townExternalUrlSchema.safeParse(raw);
    if (!url.success) return;
    try {
      await this.deps.openExternal(url.data);
    } catch {
      console.warn('Town: could not open the external link.');
    }
  }

  activePage(): ActiveTownPage | null {
    return this.active;
  }

  readFile({ serverUrl, bundle }: ActiveTownPage, path: string): Promise<TownFileRead> {
    return this.deps.store.readFile(serverUrl, bundle, path);
  }

  /** True when the account, server or sign-in status changed. */
  scopeChanged(): boolean {
    const next = this.deps.scopeKey();
    if (next === this.lastScope) return false;
    this.dispose();
    this.session = new AbortController();
    this.lastScope = next;
    return true;
  }

  dispose(): void {
    this.session.abort();
    this.portraits.reset();
    this.probe = null;
    this.available = false;
    this.active = null;
    this.offeredId = null;
  }
}

function pageFor(scope: string): TownPage {
  const host = createHash('sha256').update(scope).digest('hex').slice(0, 32);
  return { origin: `${TOWN_SCHEME}://${host}.app`, viewId: randomUUID() };
}
