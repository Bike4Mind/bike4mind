import type { AuthenticatedApiClient } from '@bike4mind/client-auth';
import { townExternalUrlSchema, type TownAvailability, type TownPrepared, type TownResponse } from '@shared/town';
import { isExternallyOpenable } from '@shared/externalLinks';
import type { TownBundle, TownBundleStore, TownFileRead } from './TownBundleStore';
import { TownPortraits } from './TownPortraits';
import { TownRelay } from './TownRelay';
import type { TownStorageOwner } from './townStorageReset';

const PROBE_PATH = '/api/premium-tavern/quests';
const PROBE_TIMEOUT_MS = 30_000;

export interface TownServiceDeps {
  /** The signed-in account and server, or null when signed out. Availability is cached per key. */
  scopeKey(): string | null;
  /** A client bound to the current session, or null when signed out. */
  api(): Pick<AuthenticatedApiClient, 'get' | 'getAxiosInstance'> | null;
  serverUrl(): string;
  store: Pick<TownBundleStore, 'peek' | 'load' | 'readFile'>;
  /** Whose data the page's own storage holds. */
  storageOwner: Pick<TownStorageOwner, 'is' | 'set'>;
  openExternal(url: string): void;
  /** For addresses outside the signed-in server; it adds nothing of the session's. */
  fetch(url: string, init: RequestInit): Promise<Response>;
}

const SIGNED_OUT: TownPrepared = {
  ok: false,
  kind: 'signed-out',
  error: 'You are signed out. Sign in again to open the Town.',
};

/** What the `town:*` IPC handlers answer. Every payload is parsed here; nothing here throws. */
export class TownService {
  private availabilityCache: { scope: string; value: TownAvailability } | null = null;
  /** `resetFor` is the account the page's storage has yet to be emptied for. */
  private active: { bundle: TownBundle; serverUrl: string; resetFor: string | null } | null = null;
  /** Aborted by every sign-out and account switch: nothing started before one answers after it. */
  private session = new AbortController();
  private lastScope: string | null;
  private readonly relay = new TownRelay(() => {
    const api = this.deps.scopeKey() ? this.deps.api() : null;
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
    const scope = this.deps.scopeKey();
    const api = this.deps.api();
    if (!scope || !api) return 'signed-out';
    if (this.availabilityCache?.scope === scope) return this.availabilityCache.value;
    const { signal } = this.session;
    const [served, published] = await Promise.all([
      api.get<unknown>(PROBE_PATH, { timeout: PROBE_TIMEOUT_MS, signal, maxRedirects: 0 }).then(
        () => true,
        () => false
      ),
      this.deps.store.peek(this.deps.serverUrl()),
    ]);
    if (signal.aborted) return 'signed-out';
    // A bundle this app is too old for still shows the place, which then says so.
    const value =
      served && (published.status === 'ok' || published.status === 'needs-update') ? 'available' : 'unavailable';
    // A refusal can be a server that was briefly out of reach, so only a yes is kept.
    if (value === 'available') this.availabilityCache = { scope, value };
    return value;
  }

  async prepare(): Promise<TownPrepared> {
    const scope = this.deps.scopeKey();
    if (!scope) return SIGNED_OUT;
    const { signal } = this.session;
    const serverUrl = this.deps.serverUrl();
    const [load, ownStorage] = await Promise.all([
      this.deps.store.load(serverUrl).catch(() => ({ status: 'unreachable' as const })),
      this.deps.storageOwner.is(scope),
    ]);
    if (signal.aborted) return SIGNED_OUT;
    if (load.status === 'needs-update') {
      return { ok: false, kind: 'needs-update', error: 'The Town needs a newer version of this app.' };
    }
    if (load.status !== 'ok') {
      return {
        ok: false,
        kind: 'failed',
        error:
          load.status === 'absent'
            ? 'This server does not have the Town right now.'
            : 'The Town could not be downloaded. Check your connection and try again.',
      };
    }
    this.active = { bundle: load.bundle, serverUrl, resetFor: ownStorage ? null : scope };
    return { ok: true };
  }

  request(raw: unknown): Promise<TownResponse> {
    return this.relay.request(raw);
  }

  portrait(raw: unknown): Promise<string | null> {
    return this.portraits.portrait(raw);
  }

  openExternal(raw: unknown): void {
    const url = townExternalUrlSchema.safeParse(raw);
    if (url.success && isExternallyOpenable(url.data)) this.deps.openExternal(url.data);
  }

  activeBundle(): TownBundle | null {
    return this.active?.bundle ?? null;
  }

  /** Ends the storage reset, or null when the storage is already this account's. */
  storageReset(): (() => Promise<void>) | null {
    const { active } = this;
    const scope = active?.resetFor;
    if (!active || !scope) return null;
    return async () => {
      active.resetFor = null;
      // Unsaved, the next launch only empties it once more.
      await this.deps.storageOwner.set(scope).catch(() => undefined);
    };
  }

  readFile(bundle: TownBundle, path: string): Promise<TownFileRead> {
    if (!this.active) return Promise.resolve({ status: 'not_found' });
    return this.deps.store.readFile(this.active.serverUrl, bundle, path);
  }

  /** Call on every auth change. True when the account, or whether there is one, changed. */
  scopeChanged(): boolean {
    const next = this.deps.scopeKey();
    if (next === this.lastScope) return false;
    this.lastScope = next;
    this.session.abort();
    this.session = new AbortController();
    this.portraits.reset();
    this.availabilityCache = null;
    this.active = null;
    return true;
  }
}
