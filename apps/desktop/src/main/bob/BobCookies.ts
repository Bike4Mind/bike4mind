import {
  COOKIE_IMPORT_MESSAGES,
  cookieHostRequestSchema,
  cookieImportRequestSchema,
  cookieProfileRequestSchema,
  cookieUrlRequestSchema,
  type ChromeCookieHost,
  type ChromeProfile,
  type CookieImportFailure,
  type CookieImportSkip,
  type CookieImportState,
} from '@shared/browserCookies';
import type { BobFailure, BobResult } from '@shared/bob';
import type { CookieImporter } from '../chat/browser/cookies/CookieImporter';

/** In memory, not `persist:`: nothing a signed-in read leaves behind outlives the app. */
export const BOB_COOKIE_PARTITION = 'bob-signed-in';

export type BobCookieJar = Pick<
  CookieImporter,
  'state' | 'profiles' | 'hosts' | 'importSites' | 'forget' | 'clear' | 'usesImportedCookies'
>;

const INVALID: BobFailure = { ok: false, kind: 'failed', error: 'That request is not one Bob takes.' };
const FAILED: BobFailure = { ok: false, kind: 'failed', error: "Could not update Bob's imported sites." };
const IMPORT_FAILED: BobFailure = { ok: false, kind: 'failed', error: COOKIE_IMPORT_MESSAGES.failed };

function refusal(failure: CookieImportFailure, message: string): BobFailure {
  return { ok: false, kind: failure === 'unsupported-platform' ? 'unavailable' : 'failed', error: message };
}

// Rebuilt field by field, so nothing the importer might add later can ride along to the renderer.
const hostsOf = (hosts: ChromeCookieHost[]): ChromeCookieHost[] =>
  hosts.map(({ host, cookies }) => ({ host, cookies }));
const stateOf = (state: CookieImportState): CookieImportState => ({
  supported: state.supported,
  unsupported: state.unsupported,
  sites: state.sites.map(({ host, cookies, profile }) => ({ host, cookies, profile })),
});

const withScheme = (url: string) => (/^[a-z][a-z0-9+.-]*:\/\//i.test(url) ? url : `https://${url}`);

/** What the `bob:cookies-*` handlers answer: Bob's own jar. Every payload is parsed here; nothing here throws. */
export class BobCookies {
  private readonly mutations = new Set<Promise<unknown>>();
  private importAttempted = false;
  private retired = false;

  constructor(private readonly jar: BobCookieJar) {}

  async state(): Promise<BobResult<{ state: CookieImportState }>> {
    try {
      return { ok: true, state: stateOf(await this.jar.state()) };
    } catch {
      return FAILED;
    }
  }

  async profiles(): Promise<BobResult<{ profiles: ChromeProfile[] }>> {
    try {
      const found = await this.jar.profiles();
      if (!found.ok) return refusal(found.failure, found.message);
      return { ok: true, profiles: found.profiles.map(({ dir, name, primary }) => ({ dir, name, primary })) };
    } catch {
      return IMPORT_FAILED;
    }
  }

  async hosts(raw: unknown): Promise<BobResult<{ hosts: ChromeCookieHost[] }>> {
    const request = cookieProfileRequestSchema.safeParse(raw);
    if (!request.success) return INVALID;
    try {
      const found = await this.jar.hosts(request.data.profileDir);
      return found.ok ? { ok: true, hosts: hostsOf(found.hosts) } : refusal(found.failure, found.message);
    } catch {
      return IMPORT_FAILED;
    }
  }

  async importSites(
    raw: unknown
  ): Promise<BobResult<{ state: CookieImportState; imported: ChromeCookieHost[]; skipped: CookieImportSkip[] }>> {
    const request = cookieImportRequestSchema.safeParse(raw);
    if (!request.success) return INVALID;
    if (this.retired) return FAILED;
    this.importAttempted = true;
    try {
      const outcome = await this.trackMutation(() => this.jar.importSites(request.data.profileDir, request.data.hosts));
      if (!outcome.ok) return refusal(outcome.failure, outcome.message);
      return {
        ok: true,
        state: stateOf(outcome.state),
        imported: hostsOf(outcome.imported),
        skipped: outcome.skipped.map(({ reason, cookies }) => ({ reason, cookies })),
      };
    } catch {
      return IMPORT_FAILED;
    }
  }

  async forget(raw: unknown): Promise<BobResult<{ state: CookieImportState }>> {
    const request = cookieHostRequestSchema.safeParse(raw);
    if (!request.success) return INVALID;
    try {
      return { ok: true, state: stateOf(await this.trackMutation(() => this.jar.forget(request.data.host))) };
    } catch {
      return FAILED;
    }
  }

  async clear(): Promise<BobResult<{ state: CookieImportState }>> {
    try {
      return { ok: true, state: stateOf(await this.trackMutation(() => this.jar.clear())) };
    } catch {
      return FAILED;
    }
  }

  usesImportedCookies(raw: unknown): BobResult<{ signedIn: boolean }> {
    const request = cookieUrlRequestSchema.safeParse(raw);
    if (!request.success) return INVALID;
    const ready = !this.retired && this.mutations.size === 0;
    return { ok: true, signedIn: ready && this.jar.usesImportedCookies(withScheme(request.data.url)) };
  }

  /** The caller detaches this jar first, so a late import can only finish in the retired partition. */
  async retire(): Promise<void> {
    this.retired = true;
    if (!this.importAttempted) return;
    await Promise.allSettled(this.mutations);
    await this.jar.clear();
  }

  private async trackMutation<T>(operation: () => Promise<T>): Promise<T> {
    if (this.retired) throw new Error('This Bob browser session has ended.');
    const pending = Promise.allSettled(this.mutations).then(operation);
    this.mutations.add(pending);
    try {
      return await pending;
    } finally {
      this.mutations.delete(pending);
    }
  }
}
