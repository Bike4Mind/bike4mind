import { isAxiosError } from 'axios';
import { z } from 'zod';
import { ARTIFACT_VIEW_TREND_DAYS } from '@bike4mind/common';
import type { AuthenticatedApiClient } from '@bike4mind/client-auth';
import { ARTIFACT_FILTER_TYPES } from '@shared/chat';
import type {
  ChatArtifactAccessLevel,
  ChatArtifactActionResult,
  ChatArtifactContent,
  ChatArtifactCounts,
  ChatArtifactCountsQuery,
  ChatArtifactDownloadResult,
  ChatArtifactFacets,
  ChatArtifactLive,
  ChatArtifactUnpublishResult,
  ChatArtifactLibrary,
  ChatArtifactListQuery,
  ChatArtifactSummary,
  ChatArtifactVersionContent,
  ChatArtifactVersions,
  ChatArtifactVersionSummary,
} from '@shared/chat';

const ARTIFACTS_ENDPOINT = '/api/artifacts';
const PUBLISHED_ARTIFACTS_ENDPOINT = '/api/publish/artifacts';

/** The server's artifact types the sidebar counts, which are the ones it offers as filters. */
const COUNTED_TYPES = ARTIFACT_FILTER_TYPES;

/**
 * File extension per type, so a download opens in the right tool. Mirrors the web library's
 * download; anything it does not name is plain text.
 */
const TYPE_EXTENSION: Record<string, string> = {
  html: 'html',
  react: 'jsx',
  svg: 'svg',
  mermaid: 'mmd',
  recharts: 'json',
  python: 'py',
};

const ACCESS_LEVELS = ['public', 'organization', 'project', 'private', 'passphrase', 'domain'] as const;

/**
 * The tag ArtifactPublisher stamps on every row it writes, and what "Desktop" means as an origin:
 * there is no `createdFrom` filter, but the list route matches `tags` with `$in` and
 * `excludeTags` with `$nin` (artifactService/list.ts), so both origins narrow at the database.
 *
 * MUST STAY IN STEP with the `tags` in ArtifactPublisher.buildPayload.
 */
const DESKTOP_TAG = 'desktop';

/** The route caps `limit` at 100 and rejects more. */
const MAX_PAGE_SIZE = 100;
const DEFAULT_PAGE_SIZE = 50;

const SIGNED_OUT = 'Sign in to see your artifacts.';
const ACCOUNT_CHANGED = 'Your account changed while loading. Refresh to see your artifacts.';

/** The renderer's query, checked here because IPC arguments are untrusted. */
const listQuerySchema = z
  .object({
    offset: z.number().int().min(0).optional(),
    limit: z.number().int().min(1).max(MAX_PAGE_SIZE).optional(),
    search: z.string().max(200).optional(),
    type: z.union([z.string().max(50), z.array(z.string().max(50)).min(1).max(20)]).optional(),
    origin: z.enum(['desktop', 'web']).optional(),
    sortBy: z.enum(['updatedAt', 'createdAt', 'title', 'type']).optional(),
    sortOrder: z.enum(['asc', 'desc']).optional(),
    liveStatus: z.enum(['live', 'notPublished']).optional(),
    access: z
      .union([z.enum(ACCESS_LEVELS), z.array(z.enum(ACCESS_LEVELS)).min(1).max(ACCESS_LEVELS.length)])
      .optional(),
    facets: z.boolean().optional(),
  })
  .optional();

const countsQuerySchema = z.object({ origin: z.enum(['desktop', 'web']).optional() }).optional();

/** An artifact id goes into a URL path, so it is checked rather than trusted from IPC. */
const idSchema = z.string().min(1).max(200);
const accessChangeSchema = z.object({
  publicId: idSchema,
  visibility: z.enum(['private', 'organization', 'public']),
  clearGate: z.boolean(),
});
const titleSchema = z.string().trim().min(1).max(255);

/** Where `download` writes, injected so main supplies the dialog and the file system. */
export interface ArtifactLibraryFiles {
  writeFile(path: string, content: string): Promise<void>;
}

/**
 * Reads the artifacts this account has on the server, for the Artifacts place.
 *
 * Deliberately the SERVER's copy rather than a walk of the local session files. A desktop
 * session is local, but an artifact is not: it is posted to `/api/artifacts` as it is made, so
 * the server holds the union of every machine this account uses - and it is also the only
 * version that reflects an edit made in the web app.
 *
 * The cost is that this needs the network and a signed-in account, so both failures are values
 * the place can render rather than exceptions (see ChatArtifactLibrary.error).
 */
export class ArtifactLibrary {
  /**
   * Signed thumbnail links by artifact id, from the latest list that carried each. The renderer asks
   * by id and never names a URL, so this cannot be used to fetch an arbitrary address. They belong
   * to `scope`, the account and environment that listed them, and are dropped when it changes.
   */
  private readonly thumbnailUrls = new Map<string, string>();
  private scope: string | null = null;
  /** Rises with every scope change, so work begun before one is caught even if the same account returns. */
  private scopeEpoch = 0;

  constructor(
    private readonly getApiClient: () => AuthenticatedApiClient | null,
    /** The signed-in account and environment as one key; null while either is unknown. */
    private readonly getScope: () => string | null,
    private readonly logger: { debug(message: string): void },
    private readonly files?: ArtifactLibraryFiles
  ) {}

  /**
   * Follow the auth scope: drops the thumbnail links when it changed, and returns the current epoch.
   * Main calls it on every auth change; each read calls it too, so neither depends on the other.
   */
  syncScope(): number {
    const scope = this.getScope();
    if (scope !== this.scope) {
      this.scope = scope;
      this.scopeEpoch += 1;
      this.thumbnailUrls.clear();
    }
    return this.scopeEpoch;
  }

  async list(rawQuery?: unknown): Promise<ChatArtifactLibrary> {
    const parsed = listQuerySchema.safeParse(rawQuery);
    if (!parsed.success) return { artifacts: [], total: 0, hasMore: false, error: 'Invalid artifact query.' };
    const query: ChatArtifactListQuery = parsed.data ?? {};

    const api = this.getApiClient();
    if (!api) return { artifacts: [], total: 0, hasMore: false, error: SIGNED_OUT };
    const epoch = this.syncScope();

    try {
      const response = await api.getAxiosInstance().get(ARTIFACTS_ENDPOINT, { params: toListParams(query) });
      if (this.syncScope() !== epoch) return { artifacts: [], total: 0, hasMore: false, error: ACCOUNT_CHANGED };
      const library = toLibrary(response.data, response.config?.baseURL ?? api.getAxiosInstance().defaults.baseURL);
      this.rememberThumbnails(response.data);
      // A server older than `excludeTags` ignores it and answers with every row, so the Web origin
      // is also enforced on the page itself; its total is then the unfiltered one.
      return query.origin === 'web'
        ? { ...library, artifacts: library.artifacts.filter(artifact => artifact.origin === 'web') }
        : library;
    } catch (err) {
      const error = describe(err);
      this.logger.debug(`ARTIFACTS: library list failed: ${error}`);
      return { artifacts: [], total: 0, hasMore: false, error };
    }
  }

  /**
   * The origin counts and the per-type counts, as one-row reads (`limit: 1` still reports the total).
   * The server has no group-by, so each type is its own read; they run together and are cheap
   * counts, with no `facets` and so no library-wide live-page scan. Status and Access counts
   * are NOT here: they ride on the list call itself (`facets: true`).
   */
  async counts(rawQuery?: unknown): Promise<ChatArtifactCounts> {
    const parsed = countsQuerySchema.safeParse(rawQuery);
    const query: ChatArtifactCountsQuery = parsed.success ? (parsed.data ?? {}) : {};
    const api = this.getApiClient();
    if (!api) return { all: 0, desktop: 0, web: 0, error: SIGNED_OUT };

    try {
      const http = api.getAxiosInstance();
      const originParams = originFilterParams(query.origin);
      const total = async (extra: Record<string, unknown>) =>
        toLibrary((await http.get(ARTIFACTS_ENDPOINT, { params: { limit: 1, ...extra } })).data).total;
      const [allTotal, desktopTotal, ...typeTotals] = await Promise.all([
        total({}),
        total({ tags: [DESKTOP_TAG] }),
        ...COUNTED_TYPES.map(type => total({ ...originParams, type })),
      ]);
      const types: Record<string, number> = {};
      COUNTED_TYPES.forEach((type, index) => {
        types[type] = typeTotals[index] ?? 0;
      });
      return { all: allTotal, desktop: desktopTotal, web: Math.max(0, allTotal - desktopTotal), types };
    } catch (err) {
      const error = describe(err);
      this.logger.debug(`ARTIFACTS: library counts failed: ${error}`);
      return { all: 0, desktop: 0, web: 0, error };
    }
  }

  async rename(rawId: unknown, rawTitle: unknown): Promise<ChatArtifactActionResult> {
    const id = idSchema.safeParse(rawId);
    const title = titleSchema.safeParse(rawTitle);
    if (!id.success) return { ok: false, error: 'That artifact could not be found.' };
    if (!title.success) return { ok: false, error: 'Give the artifact a title.' };
    const api = this.getApiClient();
    if (!api) return { ok: false, error: SIGNED_OUT };

    try {
      await api.getAxiosInstance().put(`${ARTIFACTS_ENDPOINT}/${encodeURIComponent(id.data)}`, { title: title.data });
      return { ok: true };
    } catch (err) {
      const error = describe(err);
      this.logger.debug(`ARTIFACTS: renaming ${id.data} failed: ${error}`);
      return { ok: false, error };
    }
  }

  /**
   * Changes the live page itself rather than publishing again: a re-publish picks its page by a
   * slug built from the CURRENT title, so after a rename it would leave the old page, and its old
   * access, up. `clearGate` also removes a passphrase or domain gate, which a visibility change
   * alone keeps.
   */
  async setAccess(rawChange: unknown): Promise<ChatArtifactActionResult> {
    const change = accessChangeSchema.safeParse(rawChange);
    if (!change.success) return { ok: false, error: 'That page could not be found.' };
    const api = this.getApiClient();
    if (!api) return { ok: false, error: SIGNED_OUT };

    const { publicId, visibility, clearGate } = change.data;
    try {
      await api.getAxiosInstance().patch(`${PUBLISHED_ARTIFACTS_ENDPOINT}/${encodeURIComponent(publicId)}`, {
        visibility,
        ...(clearGate ? { accessGate: null } : {}),
      });
      return { ok: true };
    } catch (err) {
      const error = describe(err);
      this.logger.debug(`ARTIFACTS: changing access of ${publicId} failed: ${error}`);
      return { ok: false, error };
    }
  }

  /** `unpublish` rides in the body, where the route reads it; it also takes the live pages down. */
  async delete(rawId: unknown, unpublish: unknown): Promise<ChatArtifactActionResult> {
    const id = idSchema.safeParse(rawId);
    if (!id.success || typeof unpublish !== 'boolean') return { ok: false, error: 'Invalid delete request.' };
    const api = this.getApiClient();
    if (!api) return { ok: false, error: SIGNED_OUT };

    try {
      await api.getAxiosInstance().delete(`${ARTIFACTS_ENDPOINT}/${encodeURIComponent(id.data)}`, {
        data: { unpublish },
      });
      return { ok: true };
    } catch (err) {
      const error = describe(err);
      this.logger.debug(`ARTIFACTS: deleting ${id.data} failed: ${error}`);
      return { ok: false, error };
    }
  }

  /**
   * Takes down every live page published from the artifact with ONE bulk request. Listing the
   * pages and deleting them one by one would stop at the list's page size and leave the rest live.
   */
  async unpublish(rawId: unknown): Promise<ChatArtifactUnpublishResult> {
    const id = idSchema.safeParse(rawId);
    if (!id.success) return { ok: false, error: 'Invalid artifact.' };
    const api = this.getApiClient();
    if (!api) return { ok: false, error: SIGNED_OUT };

    try {
      const response = await api
        .getAxiosInstance()
        .delete(PUBLISHED_ARTIFACTS_ENDPOINT, { params: { sourceArtifactId: id.data } });
      const unpublished = asRecord(response.data)?.unpublished;
      return { ok: true, unpublished: typeof unpublished === 'number' ? unpublished : 0 };
    } catch (err) {
      const error = describe(err);
      this.logger.debug(`ARTIFACTS: unpublishing ${id.data} failed: ${error}`);
      return { ok: false, error };
    }
  }

  /** Reads the body, asks `pickSavePath` where it goes, and writes it. `null` from the picker is a cancel. */
  async download(
    rawId: unknown,
    pickSavePath: (suggestedName: string) => Promise<string | null>
  ): Promise<ChatArtifactDownloadResult> {
    const id = idSchema.safeParse(rawId);
    if (!id.success) return { status: 'failed', error: 'Invalid artifact.' };
    if (!this.files) return { status: 'failed', error: 'Saving files is not available.' };

    const read = await this.read(id.data);
    if (!read.artifact) return { status: 'failed', error: read.error ?? 'Could not read this artifact.' };
    const { title, type, content } = read.artifact;

    try {
      const path = await pickSavePath(downloadFileName(title, type));
      if (!path) return { status: 'canceled' };
      await this.files.writeFile(path, content);
      return { status: 'saved', path };
    } catch (err) {
      const error = err instanceof Error ? err.message : 'Could not save the file.';
      this.logger.debug(`ARTIFACTS: downloading ${id.data} failed: ${error}`);
      return { status: 'failed', error };
    }
  }

  async read(id: string): Promise<ChatArtifactContent> {
    const api = this.getApiClient();
    if (!api) return { error: SIGNED_OUT };

    try {
      const response = await api
        .getAxiosInstance()
        .get(`${ARTIFACTS_ENDPOINT}/${encodeURIComponent(id)}`, { params: { includeContent: true } });
      const artifact = toContent(response.data);
      return artifact ? { artifact } : { error: 'The server returned no content for this artifact.' };
    } catch (err) {
      const error = describe(err);
      this.logger.debug(`ARTIFACTS: reading ${id} failed: ${error}`);
      return { error };
    }
  }

  async listVersions(id: string): Promise<ChatArtifactVersions> {
    const api = this.getApiClient();
    if (!api) return { versions: [], error: SIGNED_OUT };

    try {
      const response = await api.getAxiosInstance().get(`${ARTIFACTS_ENDPOINT}/${encodeURIComponent(id)}/versions`);
      return { versions: toVersions(response.data) };
    } catch (err) {
      const error = describe(err);
      this.logger.debug(`ARTIFACTS: versions of ${id} failed: ${error}`);
      return { versions: [], error };
    }
  }

  async readVersion(id: string, version: unknown): Promise<ChatArtifactVersionContent> {
    if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
      return { error: 'Invalid version number.' };
    }
    const api = this.getApiClient();
    if (!api) return { error: SIGNED_OUT };

    try {
      const response = await api
        .getAxiosInstance()
        .get(`${ARTIFACTS_ENDPOINT}/${encodeURIComponent(id)}/versions/${version}`);
      const parsed = versionContentSchema.safeParse(response.data);
      if (!parsed.success) return { error: 'The server returned no content for this version.' };
      const { data } = parsed.data;
      return { version: { version: data.version, content: data.content, createdAt: data.createdAt ?? '' } };
    } catch (err) {
      const error = describe(err);
      this.logger.debug(`ARTIFACTS: reading ${id} v${version} failed: ${error}`);
      return { error };
    }
  }

  /**
   * The live page's thumbnail as a data: URL. Read here because the renderer's policy admits no
   * remote image. The link is signed, so no account credential is sent with it. Null on any
   * failure, or when the account or environment changed meanwhile: the caller draws the content
   * preview instead.
   */
  async readThumbnail(rawId: unknown): Promise<string | null> {
    const id = idSchema.safeParse(rawId);
    const epoch = this.syncScope();
    const url = id.success ? this.thumbnailUrls.get(id.data) : undefined;
    if (!url) return null;
    try {
      const response = await fetch(url, {
        credentials: 'omit',
        redirect: 'error',
        signal: AbortSignal.timeout(THUMBNAIL_TIMEOUT_MS),
      });
      const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() ?? '';
      const declared = Number(response.headers.get('content-length') ?? 0);
      if (!response.ok || !THUMBNAIL_TYPES.includes(type) || declared > MAX_THUMBNAIL_BYTES) return null;
      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.length > MAX_THUMBNAIL_BYTES || this.syncScope() !== epoch) return null;
      return `data:${type};base64,${bytes.toString('base64')}`;
    } catch (err) {
      // The message only: the URL carries the signature.
      this.logger.debug(`ARTIFACTS: thumbnail of ${rawId} failed: ${err instanceof Error ? err.name : 'unknown'}`);
      return null;
    }
  }

  private rememberThumbnails(data: unknown): void {
    // With no identified account there is nobody to keep the links for.
    if (this.scope === null) return;
    const rows = asRecord(data)?.artifacts;
    if (!Array.isArray(rows)) return;
    for (const row of rows) {
      const parsed = summarySchema.safeParse(row);
      if (!parsed.success) continue;
      const url = parsed.data.live?.thumbnailUrl;
      if (url && /^https?:\/\//i.test(url)) this.thumbnailUrls.set(parsed.data.id, url);
      else this.thumbnailUrls.delete(parsed.data.id);
    }
  }
}

const MAX_THUMBNAIL_BYTES = 5 * 1024 * 1024;
const THUMBNAIL_TIMEOUT_MS = 15_000;
const THUMBNAIL_TYPES: readonly string[] = ['image/webp', 'image/png', 'image/jpeg'];

function toListParams(query: ChatArtifactListQuery): Record<string, unknown> {
  const search = query.search?.trim();
  return {
    limit: query.limit ?? DEFAULT_PAGE_SIZE,
    offset: query.offset ?? 0,
    sortBy: query.sortBy ?? 'updatedAt',
    sortOrder: query.sortOrder ?? (query.sortBy === 'title' || query.sortBy === 'type' ? 'asc' : 'desc'),
    ...(search ? { search } : {}),
    ...(query.type ? { type: singleOrMany(query.type) } : {}),
    ...originFilterParams(query.origin),
    ...(query.liveStatus ? { liveStatus: query.liveStatus } : {}),
    ...(query.access ? { access: singleOrMany(query.access) } : {}),
    ...(query.facets ? { facets: true } : {}),
  };
}

/** One value goes as a plain param, as before multi-select, so an older server still reads it. */
function singleOrMany<T>(value: T | T[]): T | T[] {
  return Array.isArray(value) && value.length === 1 ? value[0] : value;
}

function originFilterParams(origin: ChatArtifactCountsQuery['origin']): Record<string, unknown> {
  if (origin === 'desktop') return { tags: [DESKTOP_TAG] };
  if (origin === 'web') return { excludeTags: [DESKTOP_TAG] };
  return {};
}

/** `Q3 launch plan` of type `html` is `Q3 launch plan.html`; characters a file name cannot hold become `-`. */
export function downloadFileName(title: string, type: string): string {
  const cleaned =
    Array.from(
      title
        // eslint-disable-next-line no-control-regex -- control characters are exactly what is being removed
        .replace(/[\\/:*?"<>|\u0000-\u001f\u202a-\u202e\u2066-\u2069]+/g, '-')
        .replace(/^[-.\s]+|[-.\s]+$/g, '')
    )
      .slice(0, 100)
      .join('')
      .replace(/[-.\s]+$/, '') || 'artifact';
  // Windows refuses a file named for a device, whatever its extension.
  const stem = /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(cleaned) ? `${cleaned}_` : cleaned;
  return `${stem}.${TYPE_EXTENSION[type] ?? 'txt'}`;
}

/**
 * The list response is server-shaped and read defensively: this client does not own that schema,
 * and a row missing a field it did not expect must drop that row rather than the whole page.
 */
const summarySchema = z.object({
  id: z.string(),
  type: z.string(),
  title: z.string().optional().catch(undefined),
  description: z.string().optional().catch(undefined),
  // Serialized over JSON, so a Date has already become a string by the time it lands here.
  createdAt: z.string().optional().catch(undefined),
  updatedAt: z.string().optional().catch(undefined),
  version: z.number().optional().catch(undefined),
  tags: z.array(z.unknown()).optional().catch(undefined),
  metadata: z.record(z.string(), z.unknown()).optional().catch(undefined),
  sessionId: z.string().nullable().optional().catch(undefined),
  projectId: z.string().nullable().optional().catch(undefined),
  sourceExists: z.boolean().nullable().optional().catch(undefined),
  sourceName: z.string().nullable().optional().catch(undefined),
  live: z
    .object({
      publicId: z.string().catch(''),
      url: z.string(),
      visibility: z.enum(ACCESS_LEVELS).catch('private'),
      gateKind: z.enum(['passphrase', 'domain']).nullable().catch(null),
      access: z.enum(ACCESS_LEVELS).catch('private'),
      viewCount: z.number().catch(0),
      viewsLast7Days: z.array(z.number()).optional().catch(undefined),
      lastViewedAt: z.string().nullable().optional().catch(undefined),
      thumbnailUrl: z.string().nullable().optional().catch(undefined),
      liveCount: z.number().catch(1),
      publishedAt: z.string().nullable().optional().catch(undefined),
    })
    .nullable()
    .optional()
    .catch(undefined),
});

const facetsSchema = z
  .object({
    all: z.number(),
    live: z.number(),
    notPublished: z.number(),
    byAccess: z.record(z.string(), z.number()),
  })
  .optional()
  .catch(undefined);

const paginationSchema = z
  .object({ total: z.number().optional().catch(undefined), hasMore: z.boolean().optional().catch(undefined) })
  .optional()
  .catch(undefined);

const versionContentSchema = z.object({
  data: z.object({ version: z.number(), content: z.string(), createdAt: z.string().optional().catch(undefined) }),
});

const versionRowSchema = z.object({
  version: z.number(),
  createdAt: z.string().optional().catch(undefined),
  versionTag: z.string().optional().catch(undefined),
  changeDescription: z.string().optional().catch(undefined),
});

function toLibrary(data: unknown, baseUrl?: string): Omit<ChatArtifactLibrary, 'error'> {
  const body = asRecord(data);
  const rows = Array.isArray(body?.artifacts) ? body.artifacts : [];
  const artifacts = rows.map(row => toSummary(row, baseUrl)).filter((row): row is ChatArtifactSummary => row !== null);
  const pagination = paginationSchema.parse(body?.pagination);
  const facets = toFacets(body?.facets);
  return {
    artifacts,
    total: pagination?.total ?? artifacts.length,
    hasMore: pagination?.hasMore ?? false,
    ...(facets ? { facets } : {}),
  };
}

/** Access levels the server did not send count as zero, so a newer or older server cannot leave a hole. */
function toFacets(value: unknown): ChatArtifactFacets | undefined {
  const parsed = facetsSchema.parse(value);
  if (!parsed) return undefined;
  const byAccess = Object.fromEntries(ACCESS_LEVELS.map(level => [level, parsed.byAccess[level] ?? 0])) as Record<
    ChatArtifactAccessLevel,
    number
  >;
  return { all: parsed.all, live: parsed.live, notPublished: parsed.notPublished, byAccess };
}

/** The server's live path is relative to the app origin; the renderer copies and opens an absolute one. */
function toLive(
  live: z.output<typeof summarySchema>['live'],
  baseUrl: string | undefined
): ChatArtifactLive | null | undefined {
  if (!live) return live === null ? null : undefined;
  return {
    publicId: live.publicId,
    url: toAbsoluteUrl(baseUrl, live.url),
    visibility: live.visibility,
    gateKind: live.gateKind,
    access: live.access,
    viewCount: live.viewCount,
    viewsLast7Days: toViewTrend(live.viewsLast7Days),
    lastViewedAt: live.lastViewedAt ?? null,
    ...(live.thumbnailUrl ? { hasThumbnail: true } : {}),
    liveCount: Math.max(1, live.liveCount),
    ...(live.publishedAt ? { publishedAt: live.publishedAt } : {}),
  };
}

/** Always seven days, oldest first: a short or missing series is zero-filled at the old end. */
function toViewTrend(days: number[] | undefined): number[] {
  const recent = (days ?? [])
    .slice(-ARTIFACT_VIEW_TREND_DAYS)
    .map(count => (Number.isFinite(count) ? Math.max(0, count) : 0));
  return [...Array<number>(ARTIFACT_VIEW_TREND_DAYS - recent.length).fill(0), ...recent];
}

function toAbsoluteUrl(baseUrl: string | undefined, path: string): string {
  if (!baseUrl) return path;
  try {
    return new URL(path, baseUrl).toString();
  } catch {
    return path;
  }
}

function toSummary(row: unknown, baseUrl?: string): ChatArtifactSummary | null {
  const parsed = summarySchema.safeParse(row);
  if (!parsed.success) return null;
  const artifact = parsed.data;
  const createdAt = artifact.createdAt ?? '';
  const desktopSessionId = artifact.metadata?.desktopSessionId;

  return {
    id: artifact.id,
    type: artifact.type,
    title: artifact.title || 'Untitled artifact',
    createdAt,
    updatedAt: artifact.updatedAt ?? createdAt,
    origin: artifact.tags?.includes(DESKTOP_TAG) ? 'desktop' : 'web',
    ...(artifact.description ? { description: artifact.description } : {}),
    ...(artifact.version !== undefined ? { currentVersion: artifact.version } : {}),
    ...(typeof desktopSessionId === 'string' && desktopSessionId ? { desktopSessionId } : {}),
    ...(artifact.live !== undefined ? { live: toLive(artifact.live, baseUrl) } : {}),
    ...toSource(artifact),
  };
}

/** A standalone artifact (neither a notebook nor a project) is `null`; a row that predates the fields has none. */
function toSource(artifact: z.output<typeof summarySchema>): Pick<ChatArtifactSummary, 'source'> {
  if (artifact.sourceExists === undefined) return {};
  const kind = artifact.sessionId ? 'notebook' : artifact.projectId ? 'project' : null;
  if (!kind || artifact.sourceExists === null) return { source: null };
  return { source: { kind, exists: artifact.sourceExists, name: artifact.sourceName ?? null } };
}

/** `GET /api/artifacts/{id}?includeContent=true` answers `{ artifact, content }`, the body on `content.content`. */
function toContent(data: unknown): ChatArtifactContent['artifact'] {
  const body = asRecord(data);
  const summary = toSummary(body?.artifact);
  const contentRow = asRecord(body?.content);
  const content = contentRow?.content;
  if (!summary || typeof content !== 'string') return undefined;
  const version = z.number().int().positive().safeParse(contentRow?.version);
  return {
    id: summary.id,
    type: summary.type,
    title: summary.title,
    content,
    ...(version.success ? { version: version.data } : {}),
  };
}

/** `GET /api/artifacts/{id}/versions` answers `{ data: [...] }`; unreadable rows are dropped. */
function toVersions(data: unknown): ChatArtifactVersionSummary[] {
  const rows = asRecord(data)?.data;
  if (!Array.isArray(rows)) return [];
  const versions: ChatArtifactVersionSummary[] = [];
  for (const row of rows) {
    const parsed = versionRowSchema.safeParse(row);
    if (!parsed.success) continue;
    const { version, createdAt, versionTag, changeDescription } = parsed.data;
    versions.push({
      version,
      createdAt: createdAt ?? '',
      ...(versionTag ? { versionTag } : {}),
      ...(changeDescription ? { changeDescription } : {}),
    });
  }
  return versions.sort((a, b) => b.version - a.version);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : undefined;
}

function describe(err: unknown): string {
  if (isAxiosError(err)) {
    const status = err.response?.status;
    if (status === 401) return 'Your session has expired. Sign in again.';
    if (status === 404) return 'That artifact is no longer on the server.';
    if (status) return `The server answered ${status}.`;
    return 'The server could not be reached.';
  }
  return err instanceof Error ? err.message : 'Unknown error.';
}
