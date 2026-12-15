import { ArtifactTypeSchema } from '@bike4mind/common';
import { z } from 'zod';
import { CURSOR_HINT, envelope, fail, ok, paginationInput, UNTRUSTED_NOTE } from '../../results';
import { defineTool } from '../../tool';

const DEFAULT_CONTENT_CHARS = 20000;
const MAX_CONTENT_CHARS = 200000;
const ARTIFACTS_FORBIDDEN = 'Reading artifacts was refused: the key needs notebooks:read.';
const ARTIFACT_NOT_FOUND = 'No artifact (or version) with that id is visible to this key. Call list_artifacts for ids.';

export const artifactSchema = z.object({
  id: z.string(),
  type: z.string(),
  untrusted_title: z.string(),
  untrusted_description: z.string().nullable(),
  version: z.number(),
  status: z.string(),
  notebook_id: z.string().nullable(),
  published_url: z.string().nullable(),
  updated_at: z.string(),
});

export interface UpstreamArtifact {
  id?: unknown;
  type?: unknown;
  title?: unknown;
  description?: unknown;
  version?: unknown;
  version_tag?: unknown;
  change_description?: unknown;
  status?: unknown;
  session_id?: unknown;
  published_url?: unknown;
  created_at?: unknown;
  updated_at?: unknown;
  content?: unknown;
}

const strOrNull = (v: unknown) => (typeof v === 'string' ? v : null);

export const toArtifact = (a: UpstreamArtifact): z.infer<typeof artifactSchema> => ({
  id: String(a.id ?? ''),
  type: String(a.type ?? ''),
  untrusted_title: String(a.title ?? ''),
  untrusted_description: strOrNull(a.description),
  version: typeof a.version === 'number' ? a.version : 0,
  status: String(a.status ?? ''),
  notebook_id: strOrNull(a.session_id),
  published_url: strOrNull(a.published_url),
  updated_at: String(a.updated_at ?? ''),
});

export const listArtifacts = defineTool({
  name: 'list_artifacts',
  title: 'List artifacts',
  description:
    'Lists the artifacts you own, newest first. With q, a full-text search; type narrows a search. Paginated; ' +
    `drop the cursor when q or type changes. Read one with get_artifact. ${UNTRUSTED_NOTE}`,
  toolset: 'notebooks',
  scope: 'notebooks:read',
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: {
    q: z.string().trim().min(1).max(200).optional().describe('Text to search for.'),
    type: ArtifactTypeSchema.optional().describe('Only artifacts of this type; needs q.'),
    ...paginationInput,
  },
  outputSchema: envelope(z.object({ artifacts: z.array(artifactSchema), next_cursor: z.string().nullable() })),
  async handler({ q, type, limit, cursor }, ctx) {
    if (type && !q) return fail('type narrows a search: pass q as well, or omit type to list everything.');
    const res = q
      ? await ctx.transport.call('searchArtifacts', { query: { q, type, limit, cursor } })
      : await ctx.transport.call('listArtifacts', { query: { limit, cursor } });
    if (res.status === 422) return fail(CURSOR_HINT);
    if (res.status === 403) return fail(ARTIFACTS_FORBIDDEN);
    if (res.status !== 200) return fail(`Listing artifacts failed with HTTP ${res.status}. Try again shortly.`);
    const body = (res.json ?? {}) as { data?: UpstreamArtifact[]; next_cursor?: unknown };
    return ok({
      artifacts: (body.data ?? []).map(toArtifact),
      next_cursor: typeof body.next_cursor === 'string' ? body.next_cursor : null,
    });
  },
});

const RESERVED_ARTIFACT_IDS = new Set(['types', 'search']);

export const getArtifact = defineTool({
  name: 'get_artifact',
  title: 'Get an artifact',
  description:
    'Reads one artifact and its content, the current version or the version you name. Content longer than ' +
    `max_chars is cut and marked content_truncated. ${UNTRUSTED_NOTE}`,
  toolset: 'notebooks',
  scope: 'notebooks:read',
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: {
    // Same bounds as ArtifactIdParamSchema; the transport refuses path-changing values.
    artifact_id: z.string().min(1).max(200).describe('Artifact id from list_artifacts.'),
    version: z.number().int().min(1).optional().describe('A version number; omit for the current version.'),
    max_chars: z.number().int().min(100).max(MAX_CONTENT_CHARS).default(DEFAULT_CONTENT_CHARS),
  },
  outputSchema: envelope(
    z.object({
      id: z.string(),
      version: z.number(),
      version_tag: z.string().nullable(),
      artifact: artifactSchema.nullable().describe('The artifact itself; null when a past version was read.'),
      untrusted_change_description: z.string().nullable(),
      untrusted_content: z.string().nullable(),
      content_truncated: z.boolean(),
      content_chars: z.number(),
    })
  ),
  async handler({ artifact_id, version, max_chars }, ctx) {
    // Over HTTP these ids reach the sibling static routes, which answer 200 with something else.
    if (RESERVED_ARTIFACT_IDS.has(artifact_id)) return fail(ARTIFACT_NOT_FOUND);
    const res =
      version === undefined
        ? await ctx.transport.call('getArtifact', { params: { id: artifact_id } })
        : await ctx.transport.call('getArtifactVersion', { params: { id: artifact_id, version: String(version) } });
    if (res.status === 404) return fail(ARTIFACT_NOT_FOUND);
    if (res.status === 403) return fail(ARTIFACTS_FORBIDDEN);
    if (res.status !== 200) return fail(`Reading the artifact failed with HTTP ${res.status}. Try again shortly.`);
    const a = (res.json ?? {}) as UpstreamArtifact;
    const content = strOrNull(a.content);
    return ok({
      id: artifact_id,
      version: typeof a.version === 'number' ? a.version : (version ?? 0),
      version_tag: strOrNull(a.version_tag),
      artifact: version === undefined ? toArtifact(a) : null,
      untrusted_change_description: strOrNull(a.change_description),
      untrusted_content: content === null ? null : content.slice(0, max_chars),
      content_truncated: content !== null && content.length > max_chars,
      content_chars: content?.length ?? 0,
    });
  },
});
