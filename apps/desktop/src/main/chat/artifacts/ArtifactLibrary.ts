import { isAxiosError } from 'axios';
import { z } from 'zod';
import type { AuthenticatedApiClient } from '@bike4mind/client-auth';
import type {
  ChatArtifactContent,
  ChatArtifactCounts,
  ChatArtifactLibrary,
  ChatArtifactListQuery,
  ChatArtifactSummary,
  ChatArtifactVersionContent,
  ChatArtifactVersions,
  ChatArtifactVersionSummary,
} from '@shared/chat';

const ARTIFACTS_ENDPOINT = '/api/artifacts';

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

/** The renderer's query, checked here because IPC arguments are untrusted. */
const listQuerySchema = z
  .object({
    offset: z.number().int().min(0).optional(),
    limit: z.number().int().min(1).max(MAX_PAGE_SIZE).optional(),
    search: z.string().max(200).optional(),
    type: z.string().max(50).optional(),
    origin: z.enum(['desktop', 'web']).optional(),
    sortBy: z.enum(['updatedAt', 'createdAt', 'title']).optional(),
    sortOrder: z.enum(['asc', 'desc']).optional(),
  })
  .optional();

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
  constructor(
    private readonly getApiClient: () => AuthenticatedApiClient | null,
    private readonly logger: { debug(message: string): void }
  ) {}

  async list(rawQuery?: unknown): Promise<ChatArtifactLibrary> {
    const parsed = listQuerySchema.safeParse(rawQuery);
    if (!parsed.success) return { artifacts: [], total: 0, hasMore: false, error: 'Invalid artifact query.' };
    const query: ChatArtifactListQuery = parsed.data ?? {};

    const api = this.getApiClient();
    if (!api) return { artifacts: [], total: 0, hasMore: false, error: SIGNED_OUT };

    try {
      const response = await api.getAxiosInstance().get(ARTIFACTS_ENDPOINT, { params: toListParams(query) });
      const library = toLibrary(response.data);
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

  /** Two one-row reads: the unfiltered total and the desktop-tagged total. Web is the difference. */
  async counts(): Promise<ChatArtifactCounts> {
    const api = this.getApiClient();
    if (!api) return { all: 0, desktop: 0, web: 0, error: SIGNED_OUT };

    try {
      const http = api.getAxiosInstance();
      const [all, desktop] = await Promise.all([
        http.get(ARTIFACTS_ENDPOINT, { params: { limit: 1 } }),
        http.get(ARTIFACTS_ENDPOINT, { params: { limit: 1, tags: [DESKTOP_TAG] } }),
      ]);
      const allTotal = toLibrary(all.data).total;
      const desktopTotal = toLibrary(desktop.data).total;
      return { all: allTotal, desktop: desktopTotal, web: Math.max(0, allTotal - desktopTotal) };
    } catch (err) {
      const error = describe(err);
      this.logger.debug(`ARTIFACTS: library counts failed: ${error}`);
      return { all: 0, desktop: 0, web: 0, error };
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
}

function toListParams(query: ChatArtifactListQuery): Record<string, unknown> {
  const search = query.search?.trim();
  return {
    limit: query.limit ?? DEFAULT_PAGE_SIZE,
    offset: query.offset ?? 0,
    sortBy: query.sortBy ?? 'updatedAt',
    sortOrder: query.sortOrder ?? (query.sortBy === 'title' ? 'asc' : 'desc'),
    ...(search ? { search } : {}),
    ...(query.type ? { type: query.type } : {}),
    ...(query.origin === 'desktop' ? { tags: [DESKTOP_TAG] } : {}),
    ...(query.origin === 'web' ? { excludeTags: [DESKTOP_TAG] } : {}),
  };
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
});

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

function toLibrary(data: unknown): Omit<ChatArtifactLibrary, 'error'> {
  const body = asRecord(data);
  const rows = Array.isArray(body?.artifacts) ? body.artifacts : [];
  const artifacts = rows.map(toSummary).filter((row): row is ChatArtifactSummary => row !== null);
  const pagination = paginationSchema.parse(body?.pagination);
  return {
    artifacts,
    total: pagination?.total ?? artifacts.length,
    hasMore: pagination?.hasMore ?? false,
  };
}

function toSummary(row: unknown): ChatArtifactSummary | null {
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
  };
}

/** `GET /api/artifacts/{id}?includeContent=true` answers `{ artifact, content }`, the body on `content.content`. */
function toContent(data: unknown): ChatArtifactContent['artifact'] {
  const body = asRecord(data);
  const summary = toSummary(body?.artifact);
  const content = asRecord(body?.content)?.content;
  if (!summary || typeof content !== 'string') return undefined;
  return { id: summary.id, type: summary.type, title: summary.title, content };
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
