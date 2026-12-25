import { townLoginSchema } from '@shared/town';
import { sniffImageMediaType } from '../../host/attachments/storedAttachmentContent';
import { readAtMost } from './TownBundleStore';
import { TownSlots } from './TownSlots';

const AVATAR_ORIGIN = 'https://avatars.githubusercontent.com';
const AVATAR_PIXELS = 96;
export const TOWN_PORTRAIT_MAX_BYTES = 256 * 1024;
export const TOWN_PORTRAITS_IN_FLIGHT = 4;
export const TOWN_PORTRAITS_KEPT = 128;
export const TOWN_PORTRAITS_QUEUED = 128;
export const TOWN_PORTRAIT_TIMEOUT_MS = 15_000;
/** How long a failed login is left alone before the host is asked again. */
export const TOWN_PORTRAIT_RETRY_MS = 60_000;
const TYPES: ReadonlySet<string> = new Set(['image/png', 'image/jpeg', 'image/webp']);

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/**
 * Pictures of GitHub accounts, held in memory for the session. The caller gives a login and nothing
 * else: the address is built here, the request carries no credentials and follows no redirect, and
 * the bytes are passed on only when they are an image. Never throws.
 */
export class TownPortraits {
  /** By lower-case login, oldest use first. A null picture is an account without one, or a failure until `until`. */
  private readonly kept = new Map<string, { picture: string | null; until: number }>();
  private readonly loads = new Map<string, Promise<string | null>>();
  private readonly slots = new TownSlots(TOWN_PORTRAITS_IN_FLIGHT, TOWN_PORTRAITS_QUEUED);

  /** `session` aborts when the signed-in session ends; null when signed out. */
  constructor(
    private readonly session: () => AbortSignal | null,
    private readonly fetch: Fetch
  ) {}

  async portrait(raw: unknown): Promise<string | null> {
    const parsed = townLoginSchema.safeParse(raw);
    const signal = this.session();
    if (!parsed.success || !signal) return null;
    const login = parsed.data.toLowerCase();
    const known = this.kept.get(login);
    if (known && known.until > Date.now()) {
      this.keep(login, known.picture, known.until);
      return known.picture;
    }
    const inFlight = this.loads.get(login);
    if (inFlight) return inFlight;
    const load = this.slots
      .run(() => this.load(login, signal))
      .finally(() => {
        if (this.loads.get(login) === load) this.loads.delete(login);
      });
    this.loads.set(login, load);
    return load;
  }

  /** Call when the session ends. */
  reset(): void {
    this.kept.clear();
    this.loads.clear();
  }

  private async load(login: string, signal: AbortSignal): Promise<string | null> {
    if (signal.aborted) return null;
    try {
      const response = await this.fetch(`${AVATAR_ORIGIN}/${login}?size=${AVATAR_PIXELS}`, {
        credentials: 'omit',
        redirect: 'error',
        // Kept for the session and no longer, so not in the disk cache either.
        cache: 'no-store',
        signal: AbortSignal.any([signal, AbortSignal.timeout(TOWN_PORTRAIT_TIMEOUT_MS)]),
      });
      const bytes = response.ok ? await readAtMost(response, TOWN_PORTRAIT_MAX_BYTES) : null;
      if (!response.ok) await response.body?.cancel();
      if (signal.aborted) return null;
      const type = bytes && sniffImageMediaType(Buffer.from(bytes));
      const picture = bytes && type && TYPES.has(type) ? dataUrl(type, bytes) : null;
      // A host in trouble is asked again later; an account it does not know, or an unusable picture, is not.
      const settled = response.ok || response.status === 404;
      this.keep(login, picture, settled ? Infinity : Date.now() + TOWN_PORTRAIT_RETRY_MS);
      return picture;
    } catch {
      if (!signal.aborted) this.keep(login, null, Date.now() + TOWN_PORTRAIT_RETRY_MS);
      return null;
    }
  }

  private keep(login: string, picture: string | null, until: number): void {
    this.kept.delete(login);
    this.kept.set(login, { picture, until });
    const [oldest] = this.kept.keys();
    if (this.kept.size > TOWN_PORTRAITS_KEPT && oldest !== undefined) this.kept.delete(oldest);
  }
}

const dataUrl = (type: string, bytes: Uint8Array) => `data:${type};base64,${Buffer.from(bytes).toString('base64')}`;
