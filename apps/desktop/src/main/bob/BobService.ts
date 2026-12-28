import { randomUUID } from 'node:crypto';
import type { BillingPayer } from '@shared/account';
import {
  bobClassifyRequestSchema,
  bobPanelDeleteRequestSchema,
  bobPanelSaveRequestSchema,
  bobQuotaRequestSchema,
  bobReaderDeleteRequestSchema,
  bobReaderSaveRequestSchema,
  bobCompareStartRequestSchema,
  bobComparisonIdSchema,
  bobHistoryRequestSchema,
  bobRecheckRequestSchema,
  bobRunIdSchema,
  bobRunUpdateSchema,
  bobScreenshotRequestSchema,
  bobStartRequestSchema,
  type BobAvailability,
  type BobCustomPanel,
  type BobCustomReader,
  type BobCompareCandidate,
  type BobComparison,
  type BobFailure,
  type BobFullRun,
  type BobHistoryPage,
  type BobQuota,
  type BobRecheck,
  type BobResult,
  type BobRun,
  type BobScreenshot,
  type BobSuggestion,
  type BobShare,
  type BobVisibility,
} from '@shared/bob';
import {
  BOB_COMPARISON_VISIBILITY_RETRIES,
  BobApiError,
  isBobComparisonNotFound,
  toBobError,
  type BobApiClient,
} from './BobApiClient';
import { uploadBobCapture, type BobPut } from './BobCaptureUpload';
import type { BobComparisonPoller } from './BobComparisonPoller';
import { landingUrlOf, type BobCaptureResult } from './BobSignedInCapture';
import type { BobAskConsent, BobSignedInConsent } from './BobSignedInConsent';
import type { BobCookies } from './BobCookies';
import type { BobRunPoller } from './BobRunPoller';

export interface BobServiceDeps {
  /** A client bound to the current session, or null when signed out. */
  client: () => BobApiClient | null;
  /** The signed-in account and server, or null when signed out. Availability is cached per key. */
  scopeKey: () => string | null;
  payer: () => Promise<BillingPayer>;
  poller: BobRunPoller;
  comparisonPoller: BobComparisonPoller;
  /** Captures the authenticated client and a guard for the report's local side effects. */
  reportSession: () => { client: BobApiClient; webBase: string; isCurrent: () => boolean } | null;
  signedIn: {
    /** The active account's private browser partition, separate from the agent browser. */
    session: () => {
      cookies: Pick<BobCookies, 'usesImportedCookies' | 'retire'>;
      capture: (url: string, signal: AbortSignal) => Promise<BobCaptureResult>;
    } | null;
    consent: Pick<BobSignedInConsent, 'allowed'>;
    put?: BobPut;
  };
}

/** Ask where to save and return a writer for the chosen destination, or null when cancelled. */
export type BobChooseSaveFile = (defaultName: string) => Promise<((content: string) => Promise<void>) | null>;

const SIGNED_OUT: BobFailure = {
  ok: false,
  kind: 'signed-out',
  error: 'You are signed out. Sign in again to use Bob.',
};
const INVALID: BobFailure = { ok: false, kind: 'failed', error: 'That request is not one Bob takes.' };
const SESSION_CHANGED: BobFailure = {
  ok: false,
  kind: 'signed-out',
  error: 'Your Bob session changed. Open the report again to continue.',
};
const SIGNED_IN_CANCELLED: BobFailure = {
  ok: false,
  kind: 'refused',
  error: 'The signed-in read was cancelled. Start it again to continue.',
};
const FRESH_COMPARISON_MS = 10_000;
const COMPARISON_VISIBILITY_RETRY_MS = 1_000;

type FreshComparison = { expiresAt: number; read?: Promise<BobComparison> };

function failureOf(error: unknown, action: string): BobFailure {
  return toBobError(error, action).toFailure();
}

/** The copy's path on the signed-in server, or null when the path would leave it. */
export function bobWebLink(base: string, path: string): string | null {
  if (!path.startsWith('/') || path.startsWith('//')) return null;
  try {
    const origin = new URL(base);
    const link = new URL(path, origin);
    return link.origin === origin.origin ? link.toString() : null;
  } catch {
    return null;
  }
}

const slug = (text: string, max: number) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, max)
    .replace(/^-+|-+$/g, '');

/** `bob-report-<host and path>-<date>.md`, as the web download names it. */
export function bobReportFileName(url: string, createdAt: string): string {
  let site = url.trim();
  try {
    const parsed = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(site) ? site : `https://${site}`);
    site = `${parsed.hostname.replace(/^www\./, '')}${parsed.pathname}`;
  } catch {
    // Not a URL: slug the text as written.
  }
  return ['bob-report', slug(site, 60) || 'site', slug(createdAt, 10)].filter(Boolean).join('-') + '.md';
}

/** The base is read when the call starts, so an account switch mid-call cannot pair one server's path with another's host. */
function shareOf(
  base: string,
  path: string,
  visibility: BobVisibility,
  republished: boolean
): BobResult<{ share: BobShare }> {
  const url = bobWebLink(base, path);
  if (!url) return { ok: false, kind: 'failed', error: 'Bob answered with a link this app does not open.' };
  return { ok: true, share: { url, visibility, republished } };
}

/** What the `bob:*` IPC handlers answer. Every payload is parsed here; nothing here throws. */
export class BobService {
  private availabilityCache: { scope: string; value: BobAvailability } | null = null;

  private probing: Promise<BobAvailability> | null = null;
  private readonly freshComparisons = new Map<string, FreshComparison>();
  private signedInStarts = new AbortController();

  constructor(private readonly deps: BobServiceDeps) {}

  async clearCookiesOnQuit(): Promise<void> {
    this.cancelSignedInStarts();
    await this.deps.signedIn.session()?.cookies.retire();
  }

  cancelSignedInStarts(): void {
    this.signedInStarts.abort();
    this.signedInStarts = new AbortController();
  }

  /**
   * Availability without waiting: the cached answer, or undefined while a probe runs in the
   * background. For callers on a hot path, which then offer Bob from the next call on.
   */
  peekAvailability(): BobAvailability | undefined {
    const scope = this.deps.scopeKey();
    if (!scope || !this.deps.client()) return 'signed-out';
    if (this.availabilityCache?.scope === scope) return this.availabilityCache.value;
    this.probing ??= this.availability().finally(() => {
      this.probing = null;
    });
    return undefined;
  }

  async availability(): Promise<BobAvailability> {
    const scope = this.deps.scopeKey();
    const client = this.deps.client();
    if (!scope || !client) return 'signed-out';
    if (this.availabilityCache?.scope === scope) return this.availabilityCache.value;
    try {
      const value = await client.probe();
      if (this.deps.scopeKey() === scope) this.availabilityCache = { scope, value };
      return value;
    } catch (error) {
      const failure = toBobError(error, 'Checking for Bob');
      return failure.kind === 'signed-out' ? 'signed-out' : 'unavailable';
    }
  }

  /** Starts the read only: the view that shows the run owns its poll, so leaving mid-start leaves none behind. */
  async start(raw: unknown, ask?: BobAskConsent, source?: AbortSignal): Promise<BobResult<{ runId: string }>> {
    const request = bobStartRequestSchema.safeParse(raw);
    if (!request.success) return INVALID;
    const client = this.deps.client();
    if (!client) return SIGNED_OUT;
    const { signedIn, ...fields } = request.data;
    const scopeSignal = this.signedInStarts.signal;
    const stop = signedIn ? (source ? AbortSignal.any([scopeSignal, source]) : scopeSignal) : undefined;
    let organizationId: string | null;
    try {
      // Read before a signed-in capture, so switching account mid-capture cannot bill another one.
      organizationId = (await this.deps.payer()).organization_id;
    } catch (error) {
      return stop?.aborted ? SIGNED_IN_CANCELLED : failureOf(error, 'Starting the read');
    }
    let capture: { signedIn: true; captureId: string } | undefined;
    if (stop) {
      if (stop.aborted) return SIGNED_IN_CANCELLED;
      const prepared = await this.prepareSignedIn(client, fields.url, ask, stop);
      if (stop.aborted) return SIGNED_IN_CANCELLED;
      if (!prepared.ok) return prepared;
      capture = { signedIn: true, captureId: prepared.captureId };
    }
    const runId = randomUUID();
    try {
      const args = { ...fields, runId, organizationId };
      if (capture) await client.startRun({ ...args, ...capture }, stop);
      else await client.startRun(args);
    } catch (error) {
      return stop?.aborted ? SIGNED_IN_CANCELLED : failureOf(error, 'Starting the read');
    }
    return stop?.aborted ? SIGNED_IN_CANCELLED : { ok: true, runId };
  }

  /**
   * Server support, consent, capture, then upload. Nothing is captured for a server that would read signed out, and
   * nothing is uploaded unless the user allowed it and the capture was signed in.
   */
  private async prepareSignedIn(
    client: BobApiClient,
    rawUrl: string,
    ask: BobAskConsent | undefined,
    stop: AbortSignal
  ): Promise<BobResult<{ captureId: string }>> {
    const { signedIn } = this.deps;
    const session = signedIn.session();
    if (!session) return SIGNED_OUT;
    const url = landingUrlOf(rawUrl);
    if (!url) return { ok: false, kind: 'failed', error: 'That is not an address Bob reads.', field: 'url' };
    const covered = session.cookies.usesImportedCookies({ url: url.href });
    if (!covered.ok || !covered.signedIn) {
      return {
        ok: false,
        kind: 'failed',
        error: 'Bob has no imported sign-in for this site. Import it again to read it signed in.',
      };
    }
    try {
      await client.requireSignedInReads(stop);
    } catch (error) {
      return failureOf(error, 'Checking for signed-in reads');
    }
    if (stop.aborted) return SIGNED_IN_CANCELLED;
    let allowed: boolean;
    try {
      allowed = await signedIn.consent.allowed(url, ask, stop);
    } catch (error) {
      return failureOf(error, 'Getting permission to read the site signed in');
    }
    if (stop.aborted) return SIGNED_IN_CANCELLED;
    if (!allowed) {
      return { ok: false, kind: 'refused', error: 'Bob did not read this site signed in: you did not allow it.' };
    }
    let captured: BobCaptureResult;
    try {
      captured = await session.capture(url.href, stop);
    } catch (error) {
      return failureOf(error, 'Capturing the site');
    }
    if (stop.aborted) return SIGNED_IN_CANCELLED;
    if (!captured.ok) return { ok: false, kind: 'failed', error: captured.error };
    try {
      return {
        ok: true,
        captureId: await uploadBobCapture(client, captured.bundle, captured.screenshots, stop, signedIn.put),
      };
    } catch (error) {
      return failureOf(error, 'Uploading the pages');
    }
  }

  async read(raw: unknown): Promise<BobResult<{ run: BobRun }>> {
    const runId = bobRunIdSchema.safeParse(raw);
    if (!runId.success) return INVALID;
    const client = this.deps.client();
    if (!client) return SIGNED_OUT;
    try {
      return { ok: true, run: await client.getRun(runId.data) };
    } catch (error) {
      return failureOf(error, 'Reading the run');
    }
  }

  async quota(raw?: unknown): Promise<BobResult<{ quota: BobQuota }>> {
    const request = bobQuotaRequestSchema.safeParse(raw ?? {});
    if (!request.success) return INVALID;
    const client = this.deps.client();
    if (!client) return SIGNED_OUT;
    try {
      const { organization_id } = await this.deps.payer();
      return { ok: true, quota: await client.getQuota(organization_id, request.data) };
    } catch (error) {
      return failureOf(error, 'Reading runs left');
    }
  }

  async panels(): Promise<BobResult<{ panels: BobCustomPanel[] }>> {
    const client = this.deps.client();
    if (!client) return SIGNED_OUT;
    try {
      const { organization_id } = await this.deps.payer();
      return { ok: true, panels: await client.listPanels(organization_id) };
    } catch (error) {
      return failureOf(error, 'Reading your panels');
    }
  }

  async savePanel(raw: unknown): Promise<BobResult<{ panel: BobCustomPanel }>> {
    const request = bobPanelSaveRequestSchema.safeParse(raw);
    if (!request.success) return INVALID;
    const client = this.deps.client();
    if (!client) return SIGNED_OUT;
    try {
      const { organization_id } = await this.deps.payer();
      return { ok: true, panel: await client.savePanel(request.data, organization_id) };
    } catch (error) {
      return failureOf(error, 'Saving the panel');
    }
  }

  async deletePanel(raw: unknown): Promise<BobResult<object>> {
    const request = bobPanelDeleteRequestSchema.safeParse(raw);
    if (!request.success) return INVALID;
    const client = this.deps.client();
    if (!client) return SIGNED_OUT;
    try {
      const { organization_id } = await this.deps.payer();
      await client.deletePanel(request.data.id, organization_id);
      return { ok: true };
    } catch (error) {
      return failureOf(error, 'Deleting the panel');
    }
  }

  async readers(): Promise<BobResult<{ readers: BobCustomReader[] }>> {
    const client = this.deps.client();
    if (!client) return SIGNED_OUT;
    try {
      const { organization_id } = await this.deps.payer();
      return { ok: true, readers: await client.listReaders(organization_id) };
    } catch (error) {
      return failureOf(error, 'Reading your readers');
    }
  }

  async saveReader(raw: unknown): Promise<BobResult<{ reader: BobCustomReader }>> {
    const request = bobReaderSaveRequestSchema.safeParse(raw);
    if (!request.success) return INVALID;
    const client = this.deps.client();
    if (!client) return SIGNED_OUT;
    try {
      const { organization_id } = await this.deps.payer();
      return { ok: true, reader: await client.saveReader(request.data, organization_id) };
    } catch (error) {
      return failureOf(error, 'Saving the reader');
    }
  }

  async deleteReader(raw: unknown): Promise<BobResult<{ panels: { id: string; name: string }[] }>> {
    const request = bobReaderDeleteRequestSchema.safeParse(raw);
    if (!request.success) return INVALID;
    const client = this.deps.client();
    if (!client) return SIGNED_OUT;
    try {
      const { organization_id } = await this.deps.payer();
      return { ok: true, panels: await client.deleteReader(request.data.id, organization_id) };
    } catch (error) {
      return failureOf(error, 'Deleting the reader');
    }
  }

  async classify(raw: unknown): Promise<BobResult<{ suggestion: BobSuggestion | null }>> {
    const request = bobClassifyRequestSchema.safeParse(raw);
    if (!request.success) return INVALID;
    const client = this.deps.client();
    if (!client) return SIGNED_OUT;
    const covered = this.deps.signedIn.session()?.cookies.usesImportedCookies({ url: request.data.url });
    if (covered?.ok && covered.signedIn) return { ok: true, suggestion: null };
    try {
      return { ok: true, suggestion: await client.classify(request.data.url) };
    } catch (error) {
      return failureOf(error, 'Suggesting a panel');
    }
  }

  async screenshot(raw: unknown): Promise<BobResult<{ screenshot: BobScreenshot }>> {
    const request = bobScreenshotRequestSchema.safeParse(raw);
    if (!request.success) return INVALID;
    const client = this.deps.client();
    if (!client) return SIGNED_OUT;
    try {
      return { ok: true, screenshot: await client.getScreenshot(request.data.runId, request.data.view) };
    } catch (error) {
      return failureOf(error, 'Loading the screenshot');
    }
  }

  async report(raw: unknown): Promise<BobResult<{ run: BobFullRun }>> {
    const runId = bobRunIdSchema.safeParse(raw);
    if (!runId.success) return INVALID;
    const client = this.deps.client();
    if (!client) return SIGNED_OUT;
    try {
      return { ok: true, run: await client.getFullRun(runId.data) };
    } catch (error) {
      return failureOf(error, 'Reading the report');
    }
  }

  async rechecks(raw: unknown): Promise<BobResult<{ rechecks: BobRecheck[] }>> {
    const runId = bobRunIdSchema.safeParse(raw);
    if (!runId.success) return INVALID;
    const client = this.deps.client();
    if (!client) return SIGNED_OUT;
    try {
      return { ok: true, rechecks: await client.getRechecks(runId.data) };
    } catch (error) {
      return failureOf(error, 'Reading the re-checks');
    }
  }

  async recheck(raw: unknown): Promise<BobResult<{ recheck: BobRecheck }>> {
    const request = bobRecheckRequestSchema.safeParse(raw);
    if (!request.success) return INVALID;
    const client = this.deps.client();
    if (!client) return SIGNED_OUT;
    try {
      return { ok: true, recheck: await client.recheck(request.data) };
    } catch (error) {
      return failureOf(error, 'Re-checking');
    }
  }

  async publishReport(raw: unknown): Promise<BobResult<{ share: BobShare }>> {
    const runId = bobRunIdSchema.safeParse(raw);
    if (!runId.success) return INVALID;
    const session = this.deps.reportSession();
    if (!session) return SIGNED_OUT;
    try {
      const copy = await session.client.publishReport(runId.data);
      if (!session.isCurrent()) return SESSION_CHANGED;
      return shareOf(session.webBase, copy.fullPath, copy.fullVisibility, copy.republished === true);
    } catch (error) {
      return failureOf(error, 'Publishing the report');
    }
  }

  async publishComparison(raw: unknown): Promise<BobResult<{ share: BobShare }>> {
    const comparisonId = bobComparisonIdSchema.safeParse(raw);
    if (!comparisonId.success) return INVALID;
    const session = this.deps.reportSession();
    if (!session) return SIGNED_OUT;
    try {
      const { you, them } = await session.client.getComparison(comparisonId.data);
      if (!session.isCurrent()) return SESSION_CHANGED;
      if (you?.signedIn === true || them?.signedIn === true) {
        return { ok: false, kind: 'refused', error: 'Comparisons with signed-in reads cannot be shared.' };
      }
      const copy = await session.client.publishComparison(comparisonId.data);
      if (!session.isCurrent()) return SESSION_CHANGED;
      return shareOf(session.webBase, copy.path, 'private', false);
    } catch (error) {
      return failureOf(error, 'Publishing the comparison');
    }
  }

  async downloadReport(raw: unknown, chooseSaveFile: BobChooseSaveFile): Promise<BobResult<{ saved: boolean }>> {
    const runId = bobRunIdSchema.safeParse(raw);
    if (!runId.success) return INVALID;
    const session = this.deps.reportSession();
    if (!session) return SIGNED_OUT;
    let run: BobRun;
    try {
      run = await session.client.getRun(runId.data);
    } catch (error) {
      return failureOf(error, 'Reading the report');
    }
    if (!session.isCurrent()) return SESSION_CHANGED;
    if (run.status !== 'ok' || !run.reportMarkdown) {
      return { ok: false, kind: 'failed', error: 'This report has nothing to download yet.' };
    }
    try {
      const write = await chooseSaveFile(bobReportFileName(run.url, run.createdAt));
      if (!write) return { ok: true, saved: false };
      if (!session.isCurrent()) return SESSION_CHANGED;
      await write(run.reportMarkdown);
      return { ok: true, saved: true };
    } catch {
      return { ok: false, kind: 'failed', error: 'The report could not be saved.' };
    }
  }

  async history(raw: unknown): Promise<BobResult<{ page: BobHistoryPage }>> {
    const request = bobHistoryRequestSchema.safeParse(raw);
    if (!request.success) return INVALID;
    const client = this.deps.client();
    if (!client) return SIGNED_OUT;
    try {
      return { ok: true, page: await client.listHistory(request.data.list, request.data.cursor) };
    } catch (error) {
      return failureOf(error, 'Listing past reads');
    }
  }

  async updateRun(raw: unknown): Promise<BobResult<object>> {
    const request = bobRunUpdateSchema.safeParse(raw);
    if (!request.success) return INVALID;
    const client = this.deps.client();
    if (!client) return SIGNED_OUT;
    const { id, ...change } = request.data;
    try {
      await client.updateRun(id, change);
      return { ok: true };
    } catch (error) {
      return failureOf(error, 'Saving the change');
    }
  }

  async deleteRun(raw: unknown): Promise<BobResult<object>> {
    const id = bobRunIdSchema.safeParse(raw);
    if (!id.success) return INVALID;
    const client = this.deps.client();
    if (!client) return SIGNED_OUT;
    try {
      await client.deleteRun(id.data);
      return { ok: true };
    } catch (error) {
      return failureOf(error, 'Deleting the report');
    }
  }

  async watch(raw: unknown): Promise<BobResult<object>> {
    const runId = bobRunIdSchema.safeParse(raw);
    if (!runId.success) return INVALID;
    const client = this.deps.client();
    if (!client) return SIGNED_OUT;
    void this.deps.poller.watch(runId.data, client);
    return { ok: true };
  }

  unwatch(raw: unknown): void {
    const runId = bobRunIdSchema.safeParse(raw);
    if (runId.success) this.deps.poller.unwatch(runId.data);
  }

  /** Mints the comparison and both run ids, then starts both reads. Like start, the view owns the poll. */
  async compareStart(raw: unknown): Promise<BobResult<{ comparisonId: string }>> {
    const request = bobCompareStartRequestSchema.safeParse(raw);
    if (!request.success) return INVALID;
    const client = this.deps.client();
    if (!client) return SIGNED_OUT;
    const scope = this.deps.scopeKey();
    const comparisonId = randomUUID();
    try {
      const { organization_id } = await this.deps.payer();
      await client.startComparison({
        comparisonId,
        you: { url: request.data.you, runId: randomUUID() },
        them: { url: request.data.them, runId: randomUUID() },
        organizationId: organization_id,
      });
    } catch (error) {
      return failureOf(error, 'Starting the comparison');
    }
    if (scope && this.deps.scopeKey() === scope) {
      const now = Date.now();
      for (const [id, fresh] of this.freshComparisons) {
        if (!fresh.read && fresh.expiresAt <= now) this.freshComparisons.delete(id);
      }
      this.freshComparisons.set(comparisonId, { expiresAt: now + FRESH_COMPARISON_MS });
    }
    return { ok: true, comparisonId };
  }

  async compareRead(raw: unknown): Promise<BobResult<{ comparison: BobComparison }>> {
    const comparisonId = bobRunIdSchema.safeParse(raw);
    if (!comparisonId.success) return INVALID;
    const client = this.deps.client();
    if (!client) return SIGNED_OUT;
    const id = comparisonId.data;
    try {
      const fresh = this.freshComparisons.get(id);
      if (fresh && (fresh.read || Date.now() < fresh.expiresAt)) {
        fresh.read ??= this.readFreshComparison(id, client, fresh).finally(() => this.freshComparisons.delete(id));
        return { ok: true, comparison: await fresh.read };
      }
      this.freshComparisons.delete(id);
      return { ok: true, comparison: await client.getComparison(id) };
    } catch (error) {
      return failureOf(error, 'Reading the comparison');
    }
  }

  private async readFreshComparison(id: string, client: BobApiClient, fresh: FreshComparison): Promise<BobComparison> {
    for (let retries = 0; ; retries += 1) {
      if (this.freshComparisons.get(id) !== fresh) throw new BobApiError('signed-out', SESSION_CHANGED.error);
      try {
        const comparison = await client.getComparison(id);
        if (this.freshComparisons.get(id) !== fresh) throw new BobApiError('signed-out', SESSION_CHANGED.error);
        return comparison;
      } catch (error) {
        if (
          !isBobComparisonNotFound(error) ||
          retries >= BOB_COMPARISON_VISIBILITY_RETRIES ||
          Date.now() + COMPARISON_VISIBILITY_RETRY_MS >= fresh.expiresAt
        ) {
          throw error;
        }
      }
      await new Promise<void>(resolve => setTimeout(resolve, COMPARISON_VISIBILITY_RETRY_MS));
    }
  }

  async compareCandidates(raw: unknown): Promise<BobResult<{ candidates: BobCompareCandidate[] }>> {
    const runId = bobRunIdSchema.safeParse(raw);
    if (!runId.success) return INVALID;
    const client = this.deps.client();
    if (!client) return SIGNED_OUT;
    try {
      return { ok: true, candidates: await client.getCompareCandidates(runId.data) };
    } catch (error) {
      return failureOf(error, 'Finding your other runs');
    }
  }

  async compareWatch(raw: unknown): Promise<BobResult<object>> {
    const comparisonId = bobRunIdSchema.safeParse(raw);
    if (!comparisonId.success) return INVALID;
    const client = this.deps.client();
    if (!client) return SIGNED_OUT;
    void this.deps.comparisonPoller.watch(comparisonId.data, client);
    return { ok: true };
  }

  compareUnwatch(raw: unknown): void {
    const comparisonId = bobRunIdSchema.safeParse(raw);
    if (comparisonId.success) this.deps.comparisonPoller.unwatch(comparisonId.data);
  }

  /** Sign-out or an account switch: stop every poll and forget the probe. */
  scopeChanged(reason: 'signed-out' | 'account-switched'): void {
    this.cancelSignedInStarts();
    this.availabilityCache = null;
    this.freshComparisons.clear();
    this.deps.poller.stopAll(reason);
    this.deps.comparisonPoller.stopAll(reason);
  }
}
