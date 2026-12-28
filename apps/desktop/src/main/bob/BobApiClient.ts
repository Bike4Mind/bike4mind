import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { isAxiosError } from 'axios';
import {
  NotAuthenticatedError,
  SessionChangedError,
  SessionRevokedError,
  type AuthenticatedApiClient,
} from '@bike4mind/client-auth';
import {
  bobCompareCandidateSchema,
  bobComparisonCopySchema,
  bobComparisonSchema,
  bobCustomPanelSchema,
  bobCustomReaderSchema,
  bobFullRunSchema,
  bobReportCopySchema,
  bobHistoryRowSchema,
  bobQuotaSchema,
  bobRecentRowSchema,
  bobRecheckLimitSchema,
  bobRecheckSchema,
  bobRunSchema,
  bobSuggestionSchema,
  type BobCompareCandidate,
  type BobComparison,
  type BobCustomPanel,
  type BobCustomReader,
  type BobComparisonCopy,
  type BobFailure,
  type BobFailureKind,
  type BobFieldError,
  type BobFullRun,
  type BobPackSource,
  type BobPanelSaveRequest,
  type BobReaderFields,
  type BobHistoryCursor,
  type BobHistoryList,
  type BobHistoryPage,
  type BobHistoryRow,
  type BobQuota,
  type BobRecentRow,
  type BobRecheck,
  type BobRecheckLimit,
  type BobRecheckRequest,
  type BobReportCopy,
  type BobRun,
  type BobScreenshot,
  type BobScreenshotView,
  type BobSuggestion,
} from '@shared/bob';

/** Bob's routes. Bob is deployed apart from the host, so a server may not serve them. */
export const BOB_ROUTE = '/api/premium-bob';

/** The account a Bob call bills: an org id, null for personal, absent for the caller's home org. */
export type BobOrganizationId = string | null | undefined;

const bobOrganizationField = (organizationId: BobOrganizationId) =>
  organizationId === undefined ? {} : { organizationId };

// A query string reads an empty organizationId as the personal account and an absent one as the home org.
const listOrganizationParam = (organizationId: BobOrganizationId) =>
  organizationId === undefined ? {} : { organizationId: organizationId ?? '' };

/** A 2xx `{ ok: false, error }` is Bob refusing the request (the daily cap, credits), not a transport error. */
const bobRefusalSchema = z.object({ ok: z.literal(false), error: z.string() });
const bobStartAcceptedSchema = z.object({ ok: z.literal(true) });

const bobMissingCaptureSchema = z.union([
  bobRefusalSchema.extend({ field: z.literal('capture') }),
  bobRefusalSchema.extend({ code: z.literal('signed_in') }),
]);

const loopbackUploadHosts = new Set(['localhost', '127.0.0.1', '[::1]']);

const bobCaptureUploadSchema = z.object({
  url: z.string().refine(value => {
    const url = URL.parse(value);
    if (!url || url.username || url.password || url.hash) return false;
    return url.protocol === 'https:' || (url.protocol === 'http:' && loopbackUploadHosts.has(url.hostname));
  }),
  headers: z.record(z.string(), z.string()),
});
const bobCaptureStartedSchema = z.object({
  ok: z.literal(true),
  captureId: z.string().min(1).max(100),
  uploads: z.object({
    bundle: bobCaptureUploadSchema,
    pages: z.array(z.object({ desktop: bobCaptureUploadSchema, phone: bobCaptureUploadSchema })),
  }),
});

/** Where to PUT one captured object: exactly these headers, exactly the size it was signed for. */
export type BobCaptureUpload = z.infer<typeof bobCaptureUploadSchema>;
export type BobCaptureUploads = z.infer<typeof bobCaptureStartedSchema>['uploads'];

/** The byte size of the bundle JSON and of each page's two PNGs, in bundle order. */
export interface BobCaptureRequest {
  bundleBytes: number;
  pages: { desktop: number; phone: number }[];
}

const SCREENSHOT_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;

// A re-check answers on the request thread within about 20 s; a gateway gives up near 30 s.
const TIMEOUT_MS = { read: 30_000, start: 90_000, screenshot: 60_000, recheck: 35_000, publish: 60_000 };

/** The server's per-kind cap on each list: recent pages by 20, archived comes whole up to 200. */
const HISTORY_LIMIT: Record<BobHistoryList, number> = { recent: 20, archived: 200 };

/** A Bob call that did not succeed, already worded for the renderer. */
export class BobApiError extends Error {
  constructor(
    readonly kind: BobFailureKind,
    message: string,
    readonly status?: number,
    readonly retryAfterMs?: number,
    readonly limit?: BobRecheckLimit,
    readonly field?: string,
    readonly fieldErrors?: BobFieldError[]
  ) {
    super(message);
    this.name = 'BobApiError';
  }

  toFailure(): BobFailure {
    return {
      ok: false,
      kind: this.kind,
      error: this.message,
      ...(this.retryAfterMs !== undefined ? { retryAfterMs: this.retryAfterMs } : {}),
      ...(this.limit !== undefined ? { limit: this.limit } : {}),
      ...(this.field !== undefined ? { field: this.field } : {}),
      ...(this.fieldErrors?.length ? { fieldErrors: this.fieldErrors } : {}),
    };
  }
}

export const BOB_COMPARISON_VISIBILITY_RETRIES = 3;

/** Only this route-specific 404 can mean delayed visibility after Bob accepted a comparison. */
export function isBobComparisonNotFound(error: unknown): boolean {
  return (
    error instanceof BobApiError &&
    error.kind === 'failed' &&
    error.status === 404 &&
    error.message === 'Comparison not found.'
  );
}

/**
 * The Bob routes this app calls, over the app's authenticated session. Shaped after the Bob
 * section of packages/cli/src/mcp/b4mApiClient.ts; every failure leaves as a BobApiError.
 */
export class BobApiClient {
  constructor(private readonly api: AuthenticatedApiClient) {}

  /**
   * Whether this server serves Bob, from a read with no side effects (`?reportCount`). That read has
   * no resource to miss, so any 404 means Bob is not there; any other answer below 500 means it is.
   */
  async probe(): Promise<'available' | 'unavailable'> {
    try {
      await this.api.get<unknown>(`${BOB_ROUTE}/bob-run`, { params: { reportCount: '' }, timeout: TIMEOUT_MS.read });
      return 'available';
    } catch (error) {
      const failure = toBobError(error, 'Checking for Bob');
      if (failure.kind === 'unavailable' || failure.status === 404) return 'unavailable';
      if (failure.kind === 'failed' && failure.status !== undefined && failure.status < 500) return 'available';
      throw failure;
    }
  }

  /** POST bob-run: start one site read under a caller-minted run id. */
  async startRun(
    args: {
      url: string;
      runId: string;
      organizationId?: BobOrganizationId;
      packId?: string;
      packSource?: BobPackSource;
      customPersonaIds?: string[];
    } & ({ signedIn: true; captureId: string } | { signedIn?: never; captureId?: never }),
    signal?: AbortSignal
  ): Promise<void> {
    const body = {
      url: args.url,
      runId: args.runId,
      ...bobOrganizationField(args.organizationId),
      ...(args.packId !== undefined ? { packId: args.packId } : {}),
      ...(args.packSource !== undefined ? { packSource: args.packSource } : {}),
      ...(args.customPersonaIds?.length ? { customPersonaIds: args.customPersonaIds } : {}),
      ...(args.signedIn ? { signedIn: true, captureId: args.captureId } : {}),
    };
    const response = await this.call('Starting the read', () =>
      this.api.post<unknown>(`${BOB_ROUTE}/bob-run`, body, { timeout: TIMEOUT_MS.start, ...(signal && { signal }) })
    );
    throwBobRefusal(response);
    if (args.signedIn && !bobStartAcceptedSchema.safeParse(response).success) {
      throw new BobApiError('failed', 'This server did not confirm the signed-in read.');
    }
  }

  /**
   * Throws unless this server reads signed in. One that does not ignores `signedIn` and would read the site signed
   * out, so this sends a start no server accepts (a loopback address, no capture id): only a server that reads
   * signed in rejects it as missing a capture. Match the capture field or signed-in code on that 400 response.
   */
  async requireSignedInReads(signal?: AbortSignal): Promise<void> {
    const body = { url: 'http://127.0.0.1', runId: randomUUID(), signedIn: true };
    let response: unknown;
    try {
      response = await this.api.post<unknown>(`${BOB_ROUTE}/bob-run`, body, { timeout: TIMEOUT_MS.read, signal });
    } catch (error) {
      if (
        isAxiosError(error) &&
        error.response?.status === 400 &&
        bobMissingCaptureSchema.safeParse(error.response.data).success
      ) {
        return;
      }
      const failure = toBobError(error, 'Checking for signed-in reads');
      if (failure.status !== 400) throw failure;
    }
    throwBobRefusal(response);
    throw new BobApiError('failed', 'This server does not support signed-in reads yet, so Bob did not read the site.');
  }

  /** POST bob-capture: a capture id and one signed upload URL per object of a signed-in capture. */
  async startCapture(
    request: BobCaptureRequest,
    signal: AbortSignal
  ): Promise<{ captureId: string; uploads: BobCaptureUploads }> {
    const response = await this.call('Preparing the upload', () =>
      this.api.post<unknown>(`${BOB_ROUTE}/bob-capture`, request, { timeout: TIMEOUT_MS.read, signal })
    );
    throwBobRefusal(response);
    const parsed = bobCaptureStartedSchema.safeParse(response);
    if (!parsed.success || parsed.data.uploads.pages.length !== request.pages.length) {
      throw new BobApiError('failed', 'This server answered the upload in a shape this app does not read.');
    }
    return { captureId: parsed.data.captureId, uploads: parsed.data.uploads };
  }

  async getRun(runId: string, signal?: AbortSignal): Promise<BobRun> {
    const response = await this.call('Reading the run', () =>
      this.api.get<unknown>(`${BOB_ROUTE}/bob-run`, {
        params: { id: runId, view: 'agent' },
        timeout: TIMEOUT_MS.read,
        signal,
      })
    );
    throwBobRefusal(response);
    const parsed = z.object({ run: bobRunSchema }).safeParse(response);
    if (!parsed.success) {
      throw new BobApiError('failed', 'This server answered the run in a shape this app does not read.');
    }
    return parsed.data.run;
  }

  /** GET bob-run?quota, for the account a start would bill. */
  async getQuota(organizationId?: BobOrganizationId, options: { customReaders?: boolean } = {}): Promise<BobQuota> {
    const params = {
      quota: '',
      ...listOrganizationParam(organizationId),
      ...(options.customReaders ? { customReaders: '' } : {}),
    };
    const response = await this.call('Reading runs left', () =>
      this.api.get<unknown>(`${BOB_ROUTE}/bob-run`, { params, timeout: TIMEOUT_MS.read })
    );
    throwBobRefusal(response);
    const parsed = z.object({ quota: bobQuotaSchema }).safeParse(response);
    if (!parsed.success) {
      throw new BobApiError('failed', 'This server answered the quota in a shape this app does not read.');
    }
    return parsed.data.quota;
  }

  /** GET bob-run?id=&screenshot=: one stored screenshot of a run, as bytes. */
  async getScreenshot(runId: string, view: BobScreenshotView): Promise<BobScreenshot> {
    const response = await this.call('Loading the screenshot', async () => {
      try {
        return await this.api.getAxiosInstance().get<ArrayBuffer>(`${BOB_ROUTE}/bob-run`, {
          params: { id: runId, screenshot: view },
          responseType: 'arraybuffer',
          timeout: TIMEOUT_MS.screenshot,
        });
      } catch (error) {
        throw decodeArrayBufferErrorBody(error);
      }
    });
    const header = response.headers['content-type'];
    const mimeType = typeof header === 'string' ? header.split(';')[0].trim().toLowerCase() : '';
    const known = SCREENSHOT_TYPES.find(type => type === mimeType);
    if (!known) throw new BobApiError('failed', 'The screenshot is not an image this app shows.');
    return { bytes: new Uint8Array(response.data), mimeType: known };
  }

  /** POST bob-compare: start a read of each site, linked as one comparison. */
  async startComparison(args: {
    comparisonId: string;
    you: { url: string; runId: string };
    them: { url: string; runId: string };
    organizationId?: BobOrganizationId;
  }): Promise<void> {
    const { organizationId, ...ids } = args;
    const body = { ...ids, ...bobOrganizationField(organizationId) };
    const response = await this.call('Starting the comparison', () =>
      this.api.post<unknown>(`${BOB_ROUTE}/bob-compare`, body, { timeout: TIMEOUT_MS.start })
    );
    throwBobRefusal(response);
    if (!bobStartAcceptedSchema.safeParse(response).success) {
      throw new BobApiError('failed', 'Bob did not confirm the comparison start.');
    }
  }

  async getComparison(comparisonId: string, signal?: AbortSignal): Promise<BobComparison> {
    const response = await this.call('Reading the comparison', () =>
      this.api.get<unknown>(`${BOB_ROUTE}/bob-compare`, {
        params: { id: comparisonId, view: 'agent' },
        timeout: TIMEOUT_MS.read,
        signal,
      })
    );
    throwBobRefusal(response);
    const parsed = z.object({ comparison: bobComparisonSchema }).safeParse(response);
    if (!parsed.success) {
      throw new BobApiError('failed', 'This server answered the comparison in a shape this app does not read.');
    }
    return parsed.data.comparison;
  }

  /** GET bob-run?compare=<runId>: the caller's other runs to compare this one with. */
  async getCompareCandidates(runId: string): Promise<BobCompareCandidate[]> {
    const response = await this.call('Finding your other runs', () =>
      this.api.get<unknown>(`${BOB_ROUTE}/bob-run`, { params: { compare: runId }, timeout: TIMEOUT_MS.read })
    );
    throwBobRefusal(response);
    const parsed = z.object({ candidates: z.array(bobCompareCandidateSchema) }).safeParse(response);
    if (!parsed.success) {
      throw new BobApiError('failed', 'This server answered the other runs in a shape this app does not read.');
    }
    return parsed.data.candidates;
  }

  /** GET bob-run?list=recent: finished runs and comparisons, newest first. Rows of an unknown kind are dropped. */
  async listRecent(limit?: number): Promise<BobRecentRow[]> {
    const response = await this.call('Listing reports', () =>
      this.api.get<unknown>(`${BOB_ROUTE}/bob-run`, {
        params: { list: 'recent', ...(limit !== undefined ? { limit } : {}) },
        timeout: TIMEOUT_MS.read,
      })
    );
    throwBobRefusal(response);
    const parsed = z.object({ runs: z.array(z.unknown()) }).safeParse(response);
    if (!parsed.success) {
      throw new BobApiError('failed', 'This server answered the list in a shape this app does not read.');
    }
    return parsed.data.runs.flatMap(row => {
      const item = bobRecentRowSchema.safeParse(row);
      return item.success ? [item.data] : [];
    });
  }

  /** GET bob-run?id= without a view: the full run the report view draws. */
  async getFullRun(runId: string): Promise<BobFullRun> {
    const response = await this.call('Reading the report', () =>
      this.api.get<unknown>(`${BOB_ROUTE}/bob-run`, { params: { id: runId }, timeout: TIMEOUT_MS.read })
    );
    throwBobRefusal(response);
    const parsed = z.object({ run: bobFullRunSchema }).safeParse(response);
    if (!parsed.success) {
      throw new BobApiError('failed', 'This server answered the report in a shape this app does not read.');
    }
    return parsed.data.run;
  }

  /**
   * GET bob-run?list=: one page of past runs and comparisons, in the order the server sent them. The recent list
   * carries favorites first and leaves them out of the rest; an older page holds single-site runs only.
   */
  async listHistory(list: BobHistoryList, cursor?: BobHistoryCursor): Promise<BobHistoryPage> {
    const params: Record<string, string | number> = { list, limit: HISTORY_LIMIT[list] };
    if (list === 'recent') params.favorites = 1;
    if (cursor) {
      params.before = cursor.before;
      if (cursor.exclude.length > 0) params.exclude = cursor.exclude.join(',');
    }
    const response = await this.call('Listing past reads', () =>
      this.api.get<unknown>(`${BOB_ROUTE}/bob-run`, { params, timeout: TIMEOUT_MS.read })
    );
    throwBobRefusal(response);
    const parsed = z.object({ runs: z.array(z.unknown()), more: z.boolean().optional() }).safeParse(response);
    if (!parsed.success) {
      throw new BobApiError('failed', 'This server answered the list in a shape this app does not read.');
    }
    const rows = parsed.data.runs.flatMap(row => {
      const item = bobHistoryRowSchema.safeParse(row);
      return item.success ? [item.data] : [];
    });
    return {
      rows,
      cursor: list === 'recent' ? nextHistoryCursor(cursor ?? null, rows, parsed.data.more === true) : null,
    };
  }

  /** PATCH bob-run?id=: label, favorite or archive. A 409 is Favorites being full, in Bob's words. */
  async updateRun(
    id: string,
    change: { favorite?: boolean; label?: string | null; archived?: boolean }
  ): Promise<void> {
    let response: unknown;
    try {
      response = (
        await this.api
          .getAxiosInstance()
          .patch<unknown>(`${BOB_ROUTE}/bob-run`, change, { params: { id }, timeout: TIMEOUT_MS.read })
      ).data;
    } catch (error) {
      throw refusedOn409(error, 'Saving the change');
    }
    throwBobRefusal(response);
  }

  /** DELETE bob-run?id=. A 409 is a run still reading; a 404 is one already gone, so done. */
  async deleteRun(id: string): Promise<void> {
    let response: unknown;
    try {
      response = await this.api.delete<unknown>(`${BOB_ROUTE}/bob-run`, { params: { id }, timeout: TIMEOUT_MS.read });
    } catch (error) {
      const failure = refusedOn409(error, 'Deleting the report');
      if (failure.kind === 'failed' && failure.status === 404) return;
      throw failure;
    }
    throwBobRefusal(response);
  }

  /** GET bob-recheck?runId=: the run's re-checks, oldest first. */
  async getRechecks(runId: string): Promise<BobRecheck[]> {
    const response = await this.call('Reading the re-checks', () =>
      this.api.get<unknown>(`${BOB_ROUTE}/bob-recheck`, { params: { runId }, timeout: TIMEOUT_MS.read })
    );
    throwBobRefusal(response);
    const parsed = z.object({ rechecks: z.array(bobRecheckSchema) }).safeParse(response);
    if (!parsed.success) {
      throw new BobApiError('failed', 'This server answered the re-checks in a shape this app does not read.');
    }
    return parsed.data.rechecks;
  }

  /**
   * POST bob-recheck: re-check one check. A 409 (not re-checkable, still reading, crawl-delay) or a 429 (a
   * rate limit or the run's busy lease) is Bob refusing in its own words, kept with its limit and wait.
   */
  async recheck(request: BobRecheckRequest): Promise<BobRecheck> {
    const body =
      request.batchId === undefined
        ? { runId: request.runId, checkId: request.checkId }
        : { runId: request.runId, checkId: request.checkId, batchId: request.batchId };
    let response: unknown;
    try {
      response = await this.api.post<unknown>(`${BOB_ROUTE}/bob-recheck`, body, { timeout: TIMEOUT_MS.recheck });
    } catch (error) {
      throw toRecheckError(error);
    }
    throwBobRefusal(response);
    const parsed = z.object({ recheck: bobRecheckSchema }).safeParse(response);
    if (!parsed.success) {
      throw new BobApiError('failed', 'This server answered the re-check in a shape this app does not read.');
    }
    return parsed.data.recheck;
  }

  /** GET bob-panels: the account's custom panels, newest first. */
  async listPanels(organizationId?: BobOrganizationId): Promise<BobCustomPanel[]> {
    const response = await this.call('Reading your panels', () =>
      this.api.get<unknown>(`${BOB_ROUTE}/bob-panels`, {
        params: listOrganizationParam(organizationId),
        timeout: TIMEOUT_MS.read,
      })
    );
    throwBobRefusal(response);
    const parsed = z.object({ panels: z.array(bobCustomPanelSchema) }).safeParse(response);
    if (!parsed.success) {
      throw new BobApiError('failed', 'This server answered the panels in a shape this app does not read.');
    }
    return parsed.data.panels;
  }

  /** POST bob-panels for a new panel, PATCH for one with an id. */
  async savePanel(request: BobPanelSaveRequest, organizationId?: BobOrganizationId): Promise<BobCustomPanel> {
    const fields = { name: request.name, basedOn: request.basedOn, readers: request.readers };
    const org = bobOrganizationField(organizationId);
    const url = `${BOB_ROUTE}/bob-panels`;
    const response = await this.call('Saving the panel', () =>
      request.id === undefined
        ? this.api.post<unknown>(url, { ...fields, ...org }, { timeout: TIMEOUT_MS.read })
        : this.patch(url, { id: request.id, ...fields, ...org })
    );
    throwBobRefusal(response);
    const parsed = z.object({ panel: bobCustomPanelSchema }).safeParse(response);
    if (!parsed.success) {
      throw new BobApiError('failed', 'This server answered the panel in a shape this app does not read.');
    }
    return parsed.data.panel;
  }

  async deletePanel(id: string, organizationId?: BobOrganizationId): Promise<void> {
    const response = await this.call('Deleting the panel', () =>
      this.api.delete<unknown>(`${BOB_ROUTE}/bob-panels`, {
        data: { id, ...bobOrganizationField(organizationId) },
        timeout: TIMEOUT_MS.read,
      })
    );
    throwBobRefusal(response);
  }

  /** GET bob-personas: the account's custom readers, newest first. */
  async listReaders(organizationId?: BobOrganizationId): Promise<BobCustomReader[]> {
    const response = await this.call('Reading your readers', () =>
      this.api.get<unknown>(`${BOB_ROUTE}/bob-personas`, {
        params: listOrganizationParam(organizationId),
        timeout: TIMEOUT_MS.read,
      })
    );
    throwBobRefusal(response);
    const parsed = z.object({ personas: z.array(bobCustomReaderSchema) }).safeParse(response);
    if (!parsed.success) {
      throw new BobApiError('failed', 'This server answered the readers in a shape this app does not read.');
    }
    return parsed.data.personas;
  }

  /** POST bob-personas copies a shipped reader with the edits laid over it; PATCH edits one of the account's. */
  async saveReader(
    request: { id: string; fields: BobReaderFields } | { copiedFrom: string; fields: BobReaderFields },
    organizationId?: BobOrganizationId
  ): Promise<BobCustomReader> {
    const org = bobOrganizationField(organizationId);
    const url = `${BOB_ROUTE}/bob-personas`;
    const response = await this.call('Saving the reader', () =>
      'id' in request
        ? this.patch(url, { ...request.fields, id: request.id, ...org })
        : this.api.post<unknown>(
            url,
            { ...request.fields, copiedFrom: request.copiedFrom, ...org },
            { timeout: TIMEOUT_MS.read }
          )
    );
    throwBobRefusal(response);
    const parsed = z.object({ persona: bobCustomReaderSchema }).safeParse(response);
    if (!parsed.success) {
      throw new BobApiError('failed', 'This server answered the reader in a shape this app does not read.');
    }
    return parsed.data.persona;
  }

  /** DELETE bob-personas: answers the account's panels the reader was taken out of. */
  async deleteReader(id: string, organizationId?: BobOrganizationId): Promise<{ id: string; name: string }[]> {
    const response = await this.call('Deleting the reader', () =>
      this.api.delete<unknown>(`${BOB_ROUTE}/bob-personas`, {
        data: { id, ...bobOrganizationField(organizationId) },
        timeout: TIMEOUT_MS.read,
      })
    );
    throwBobRefusal(response);
    const parsed = z
      .object({ panels: z.array(z.object({ id: z.string(), name: z.string() })).optional() })
      .safeParse(response);
    return parsed.success ? (parsed.data.panels ?? []) : [];
  }

  /** POST bob-classify: the panel Bob suggests for a site, or null when it could not place it. */
  async classify(url: string): Promise<BobSuggestion | null> {
    const response = await this.call('Suggesting a panel', () =>
      this.api.post<unknown>(`${BOB_ROUTE}/bob-classify`, { url }, { timeout: TIMEOUT_MS.read })
    );
    throwBobRefusal(response);
    const parsed = z
      .object({ ok: z.literal(true) })
      .and(bobSuggestionSchema)
      .safeParse(response);
    if (!parsed.success) return null;
    const { archetype, suggestedPackId, confidence } = parsed.data;
    return { archetype, suggestedPackId, confidence };
  }

  private async patch(url: string, body: unknown): Promise<unknown> {
    const response = await this.api.getAxiosInstance().patch<unknown>(url, body, { timeout: TIMEOUT_MS.read });
    return response.data;
  }

  /**
   * PUT bob-republish?id=: the run's report copy, published again only when the stored one is gone.
   * A 409 (no copy to publish) or 429 is Bob refusing in its own words.
   */
  async publishReport(runId: string): Promise<BobReportCopy> {
    const response = await this.publish('Publishing the report', () =>
      this.api.put<unknown>(`${BOB_ROUTE}/bob-republish`, undefined, {
        params: { id: runId },
        timeout: TIMEOUT_MS.publish,
      })
    );
    const parsed = bobReportCopySchema.safeParse(response);
    if (!parsed.success) {
      throw new BobApiError('failed', 'This server answered the publish in a shape this app does not read.');
    }
    return parsed.data;
  }

  /** PUT bob-compare?id=: publish a comparison's private copy. A 409 means it has not finished yet. */
  async publishComparison(comparisonId: string): Promise<BobComparisonCopy> {
    const response = await this.publish('Publishing the comparison', () =>
      this.api.put<unknown>(`${BOB_ROUTE}/bob-compare`, undefined, {
        params: { id: comparisonId },
        timeout: TIMEOUT_MS.publish,
      })
    );
    const parsed = bobComparisonCopySchema.safeParse(response);
    if (!parsed.success) {
      throw new BobApiError('failed', 'This server answered the publish in a shape this app does not read.');
    }
    return parsed.data;
  }

  private async publish(action: string, send: () => Promise<unknown>): Promise<unknown> {
    let response: unknown;
    try {
      response = await send();
    } catch (error) {
      const failure = toBobError(error, action);
      if (failure.kind === 'failed' && (failure.status === 409 || failure.status === 429)) {
        throw new BobApiError('refused', failure.message, failure.status, failure.retryAfterMs);
      }
      throw failure;
    }
    throwBobRefusal(response);
    return response;
  }

  private async call<T>(action: string, send: () => Promise<T>): Promise<T> {
    try {
      return await send();
    } catch (error) {
      throw toBobError(error, action);
    }
  }
}

/**
 * The cursor after a page of the recent list, null unless the server said `more`. It starts 1 ms past the oldest
 * listed single-site run and leaves out the runs at that instant, carrying them on when two pages share an edge.
 */
export function nextHistoryCursor(
  prev: BobHistoryCursor | null,
  rows: BobHistoryRow[],
  more: boolean
): BobHistoryCursor | null {
  if (!more) return null;
  const singles = rows.flatMap(row =>
    row.kind === 'run' && !row.favorite ? [{ runId: row.runId, at: Date.parse(row.createdAt) }] : []
  );
  const times = singles.map(single => single.at).filter(Number.isFinite);
  if (times.length === 0) return null;
  const oldest = Math.min(...times);
  const before = new Date(oldest + 1).toISOString();
  const edge = singles.filter(single => single.at === oldest).map(single => single.runId);
  const exclude = prev?.before === before ? [...new Set([...prev.exclude, ...edge])] : edge;
  return { before, exclude: exclude.slice(-100) };
}

function refusedOn409(error: unknown, action: string): BobApiError {
  const failure = toBobError(error, action);
  if (failure.kind !== 'failed' || failure.status !== 409) return failure;
  return new BobApiError('refused', failure.message, 409);
}

function throwBobRefusal(body: unknown): void {
  const refusal = bobRefusalSchema.safeParse(body);
  if (refusal.success) throw new BobApiError('refused', refusal.data.error);
}

/** The arraybuffer request leaves a JSON error body as bytes; restore it so the mapper can read it. */
function decodeArrayBufferErrorBody(error: unknown): unknown {
  if (!isAxiosError(error) || !error.response) return error;
  const { data } = error.response;
  const bytes =
    data instanceof ArrayBuffer
      ? Buffer.from(data)
      : ArrayBuffer.isView(data)
        ? Buffer.from(data.buffer, data.byteOffset, data.byteLength)
        : undefined;
  if (!bytes) return error;
  try {
    error.response.data = JSON.parse(bytes.toString('utf8'));
  } catch {
    error.response.data = undefined;
  }
  return error;
}

/** Must stay in sync with apps/client/pages/api/[...unmatchedApiPath].ts, the host's answer when no Bob route is installed. */
const HOST_UNMATCHED_ROUTE_ERROR = 'No API route matches this path';

const errorBodySchema = z.object({
  error: z.string().max(2000).optional().catch(undefined),
  message: z.string().max(2000).optional().catch(undefined),
  retryAfterMs: z.number().nonnegative().optional().catch(undefined),
  field: z.string().max(40).optional().catch(undefined),
  errors: z
    .array(z.object({ field: z.string().max(80), message: z.string().max(500) }))
    .max(50)
    .optional()
    .catch(undefined),
});

function retryAfterHeaderMs(value: unknown): number | undefined {
  if (typeof value !== 'string' || value.trim() === '') return undefined;
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds >= 0 ? Math.round(seconds * 1000) : undefined;
}

function toRecheckError(error: unknown): BobApiError {
  const failure = toBobError(error, 'Re-checking');
  if (failure.kind !== 'failed' || (failure.status !== 409 && failure.status !== 429)) return failure;
  const limit = isAxiosError(error)
    ? bobRecheckLimitSchema.safeParse((error.response?.data as { limit?: unknown } | undefined)?.limit)
    : undefined;
  return new BobApiError(
    'refused',
    failure.message,
    failure.status,
    failure.retryAfterMs,
    limit?.success ? limit.data : undefined
  );
}

/** Turn any failure into a BobApiError, never passing an axios error (or its request config) on. */
export function toBobError(error: unknown, action: string): BobApiError {
  if (error instanceof BobApiError) return error;
  if (
    error instanceof SessionRevokedError ||
    error instanceof NotAuthenticatedError ||
    error instanceof SessionChangedError
  ) {
    return new BobApiError('signed-out', 'You are signed out. Sign in again to use Bob.', 401);
  }
  if (!isAxiosError(error)) {
    return new BobApiError('failed', `${action} failed.`);
  }
  const status = error.response?.status;
  const parsed = errorBodySchema.safeParse(error.response?.data);
  const body = parsed.success ? parsed.data : {};
  const message = body.error || body.message;
  const retryAfterMs = body.retryAfterMs ?? retryAfterHeaderMs(error.response?.headers?.['retry-after']);

  if (status === 401) return new BobApiError('signed-out', 'You are signed out. Sign in again to use Bob.', 401);
  if (status === 404 && (!message || message === HOST_UNMATCHED_ROUTE_ERROR)) {
    return new BobApiError('unavailable', 'Bob is not available on this server.', 404);
  }
  if (!error.response) {
    if (error.code === 'ECONNABORTED' || error.code === 'ETIMEDOUT') {
      return new BobApiError('failed', `${action} timed out.`);
    }
    return new BobApiError('failed', `${action} failed: the server could not be reached.`);
  }
  if (message) {
    const fieldErrors = body.errors?.map(({ field, message: line }) => ({ field, message: line }));
    return new BobApiError('failed', message, status, retryAfterMs, undefined, body.field, fieldErrors);
  }
  return new BobApiError('failed', `${action} failed with HTTP ${status}.`, status, retryAfterMs);
}
