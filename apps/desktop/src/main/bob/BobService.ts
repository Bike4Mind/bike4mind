import { randomUUID } from 'node:crypto';
import type { BillingPayer } from '@shared/account';
import {
  bobComparisonIdSchema,
  bobRecheckRequestSchema,
  bobRunIdSchema,
  bobScreenshotRequestSchema,
  bobStartRequestSchema,
  type BobAvailability,
  type BobFailure,
  type BobFullRun,
  type BobQuota,
  type BobRecheck,
  type BobResult,
  type BobRun,
  type BobScreenshot,
  type BobShare,
  type BobVisibility,
} from '@shared/bob';
import { toBobError, type BobApiClient } from './BobApiClient';
import type { BobRunPoller } from './BobRunPoller';

export interface BobServiceDeps {
  /** A client bound to the current session, or null when signed out. */
  client: () => BobApiClient | null;
  /** The signed-in account and server, or null when signed out. Availability is cached per key. */
  scopeKey: () => string | null;
  payer: () => Promise<BillingPayer>;
  poller: BobRunPoller;
  /** The signed-in server's web origin, or null when signed out. */
  webBase: () => string | null;
}

/** Ask where to save through a native dialog, then write. False when the user cancelled. */
export type BobSaveFile = (file: { defaultName: string; content: string }) => Promise<boolean>;

const SIGNED_OUT: BobFailure = {
  ok: false,
  kind: 'signed-out',
  error: 'You are signed out. Sign in again to use Bob.',
};
const INVALID: BobFailure = { ok: false, kind: 'failed', error: 'That request is not one Bob takes.' };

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

  constructor(private readonly deps: BobServiceDeps) {}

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
  async start(raw: unknown): Promise<BobResult<{ runId: string }>> {
    const request = bobStartRequestSchema.safeParse(raw);
    if (!request.success) return INVALID;
    const client = this.deps.client();
    if (!client) return SIGNED_OUT;
    const runId = randomUUID();
    try {
      const { organization_id } = await this.deps.payer();
      await client.startRun({ url: request.data.url, runId, organizationId: organization_id });
    } catch (error) {
      return failureOf(error, 'Starting the read');
    }
    return { ok: true, runId };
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

  async quota(): Promise<BobResult<{ quota: BobQuota }>> {
    const client = this.deps.client();
    if (!client) return SIGNED_OUT;
    try {
      const { organization_id } = await this.deps.payer();
      return { ok: true, quota: await client.getQuota(organization_id) };
    } catch (error) {
      return failureOf(error, 'Reading runs left');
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
    const client = this.deps.client();
    const base = this.deps.webBase();
    if (!client || !base) return SIGNED_OUT;
    try {
      const copy = await client.publishReport(runId.data);
      return shareOf(base, copy.fullPath, copy.fullVisibility, copy.republished === true);
    } catch (error) {
      return failureOf(error, 'Publishing the report');
    }
  }

  async publishComparison(raw: unknown): Promise<BobResult<{ share: BobShare }>> {
    const comparisonId = bobComparisonIdSchema.safeParse(raw);
    if (!comparisonId.success) return INVALID;
    const client = this.deps.client();
    const base = this.deps.webBase();
    if (!client || !base) return SIGNED_OUT;
    try {
      const copy = await client.publishComparison(comparisonId.data);
      return shareOf(base, copy.path, 'private', false);
    } catch (error) {
      return failureOf(error, 'Publishing the comparison');
    }
  }

  async downloadReport(raw: unknown, saveFile: BobSaveFile): Promise<BobResult<{ saved: boolean }>> {
    const runId = bobRunIdSchema.safeParse(raw);
    if (!runId.success) return INVALID;
    const client = this.deps.client();
    if (!client) return SIGNED_OUT;
    let run: BobRun;
    try {
      run = await client.getRun(runId.data);
    } catch (error) {
      return failureOf(error, 'Reading the report');
    }
    if (!run.reportMarkdown) {
      return { ok: false, kind: 'failed', error: 'This report has nothing to download yet.' };
    }
    try {
      const saved = await saveFile({
        defaultName: bobReportFileName(run.url, run.createdAt),
        content: run.reportMarkdown,
      });
      return { ok: true, saved };
    } catch {
      return { ok: false, kind: 'failed', error: 'The report could not be saved.' };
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

  /** Sign-out or an account switch: stop every poll and forget the probe. */
  scopeChanged(reason: 'signed-out' | 'account-switched'): void {
    this.availabilityCache = null;
    this.deps.poller.stopAll(reason);
  }
}
