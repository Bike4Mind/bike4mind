// Test-only: an in-memory publish backend behind ApiTransport and BlobClient, so the tool tests run the real
// upload, keep and verify logic end to end. Not exported from the package.
import { createHash } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { vi } from 'vitest';
import type { ToolContext } from '../../../context';
import { registerBike4MindTools } from '../../../register';
import { makeCtx, mockBlobs } from '../../../testUtils';
import type { OperationName } from '../../../transport/operations';
import type { TransportRequest, TransportResponse } from '../../../transport/types';

export const STORAGE = 'https://storage.example.com';
export const PUBLIC_ID = 'pg1';
export const USER_ID = '65a000000000000000000001';
export const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
/** An older stored version every fake page lists after its current one. */
export const OLD_SHA = 'b'.repeat(64);
export const CONFIRMATION_ID = '11111111-2222-4333-8444-555555555555';

export const needsConfirmation = (): TransportResponse => ({
  status: 202,
  headers: {},
  json: {
    status: 'needs_confirmation',
    confirmation_id: CONFIRMATION_ID,
    confirm_url: 'https://app.example.com/mcp/confirm/x',
    expires_at: '2026-12-08T00:00:00.000Z',
  },
});

interface PageState {
  tier: string;
  files: Map<string, { bytes: Uint8Array; mime: string }>;
  visibility: string;
  title: string;
  tags: string[];
  comment_policy: string;
  description: string | null;
  source: { kind: 'bundle'; artifact_id: string | null; artifact_type: string | null };
  accessGate: { kind: string } | null;
  embedOrigins: string[];
}

type Override = (req: TransportRequest) => TransportResponse | undefined | Promise<TransportResponse | undefined>;

/** A page of `files` (path -> text) and the transport/blobs serving it. `override` answers an operation first. */
export function fakeDeployment(files: Record<string, string> = {}, page: Partial<Omit<PageState, 'files'>> = {}) {
  const state: PageState | null = Object.keys(files).length
    ? {
        files: new Map(
          Object.entries(files).map(([p, t]) => [p, { bytes: new TextEncoder().encode(t), mime: 'text/html' }])
        ),
        tier: 'user',
        visibility: 'private',
        title: 'Report',
        tags: ['q3'],
        comment_policy: 'open',
        description: 'Quarterly',
        source: { kind: 'bundle', artifact_id: null, artifact_type: null },
        accessGate: null,
        embedOrigins: [],
        ...page,
      }
    : null;
  let current = state;
  const drafts = new Map<string, { body: Record<string, unknown>; puts: Map<string, Uint8Array> }>();
  const overrides: Partial<Record<OperationName, Override>> = {};
  const writes: OperationName[] = [];
  /** Live addresses (`tier/scope_id/slug`) of pages the caller does not own, invisible to listPublishedPages. */
  const occupied = new Set<string>();
  const taken = (b: { tier?: string; scope_id?: string; slug?: string }) =>
    occupied.has(`${b.tier}/${b.scope_id}/${b.slug}`) ||
    (current !== null && b.tier === current.tier && b.scope_id === USER_ID && b.slug === 'report');
  const slugTaken = () => json(409, { error: 'A page already has this address', errorCode: 'slug_taken' });

  const resource = () => ({
    public_id: PUBLIC_ID,
    url: `https://app.example.com/p/u/${USER_ID}/report`,
    tier: current!.tier,
    scope_id: USER_ID,
    slug: 'report',
    title: current!.title,
    description: current!.description,
    tags: current!.tags,
    visibility: current!.visibility,
    comment_policy: current!.comment_policy,
    discoverable: false,
    embed_origins: current!.embedOrigins,
    access_gate: current!.accessGate,
    size_bytes: 1,
    file_count: current!.files.size,
    published_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
  });
  const detail = () => ({
    ...resource(),
    open_comment_count: 0,
    sha256_index: current!.files.has('index.html') ? sha(current!.files.get('index.html')!.bytes) : null,
    files: [...current!.files].map(([path, f]) => ({
      path,
      size: f.bytes.byteLength,
      mime_type: f.mime,
      sha256: sha(f.bytes),
    })),
    versions: [
      ...(current!.files.has('index.html')
        ? [
            {
              sha256_index: sha(current!.files.get('index.html')!.bytes),
              published_at: '2026-12-01T00:00:00.000Z',
              size_bytes: 1,
              file_count: current!.files.size,
            },
          ]
        : []),
      { sha256_index: OLD_SHA, published_at: '2026-11-01T00:00:00.000Z', size_bytes: 1, file_count: 1 },
    ],
    source: current!.source,
  });
  const json = (status: number, body?: unknown): TransportResponse => ({ status, headers: {}, json: body });

  const handlers: Partial<Record<OperationName, (r: TransportRequest) => TransportResponse>> = {
    getMe: () => json(200, { id: USER_ID }),
    getPublishedPage: () => (current ? json(200, detail()) : json(404, { error: 'Published page not found' })),
    downloadPublishedPageFile: r => ({
      status: 303,
      headers: {},
      redirect: `${STORAGE}/pages/${PUBLIC_ID}/${String(r.query?.path)}?sig=1`,
    }),
    listPublishedPageShareLinks: () => json(200, { data: [], next_cursor: null }),
    listPublishedPages: () =>
      json(200, {
        data: current ? [{ public_id: PUBLIC_ID, tier: current.tier, scope_id: USER_ID, slug: 'report' }] : [],
        next_cursor: null,
      }),
    createPublishedPageUpload: r => {
      const body = r.body as { files: { path: string; size?: number }[]; create_only?: boolean };
      if (body.create_only && taken(r.body as object)) return slugTaken();
      const id = `0000000${drafts.size}-0000-4000-8000-000000000000`;
      drafts.set(id, { body: r.body as Record<string, unknown>, puts: new Map() });
      const upload_urls = body.files
        .filter(f => f.size !== undefined)
        .map(f => ({
          path: f.path,
          url: `${STORAGE}/drafts/${id}/${f.path}?sig=1`,
          expires_at: '2026-12-07T23:10:00Z',
        }));
      return json(201, { draft_id: id, upload_urls });
    },
    finalizePublishedPage: r => {
      const draft = drafts.get(String(r.params?.draft_id));
      if (!draft) return json(404, { error: 'Draft not found' });
      const body = draft.body as {
        files: { path: string; mime_type?: string }[];
        keep?: { path: string; sha256: string }[];
        base_sha256_index?: string;
        visibility?: string;
        title?: string;
        tags?: string[];
        comment_policy?: string;
        description?: string;
        embed_origins?: string[];
        create_only?: boolean;
        tier?: string;
        scope_id?: string;
        slug?: string;
      };
      if (body.create_only && taken(body)) return slugTaken();
      // publishBundle.ts: a sent list is validated against the page it lands on; an omitted one is kept.
      const open = body.visibility === 'public' && !current?.accessGate;
      if (body.embed_origins?.length && !open) {
        return json(422, { error: 'Embed origins need an open public page', errorCode: 'EMBED_REQUIRES_OPEN_PUBLIC' });
      }
      if (current && body.base_sha256_index !== detail().sha256_index) {
        return json(409, { error: 'base_sha256_index is stale', errorCode: 'base_version_mismatch' });
      }
      const next = new Map<string, { bytes: Uint8Array; mime: string }>();
      for (const k of body.keep ?? []) next.set(k.path, current!.files.get(k.path)!);
      for (const f of body.files) {
        const bytes = draft.puts.get(f.path);
        if (!bytes) return json(422, { error: `File missing: ${f.path}` });
        next.set(f.path, { bytes, mime: f.mime_type ?? 'application/octet-stream' });
      }
      current = {
        ...(current ?? {
          tier: 'user',
          source: { kind: 'bundle', artifact_id: null, artifact_type: null },
          accessGate: null,
          description: null,
          embedOrigins: [],
        }),
        files: next,
        visibility: body.visibility ?? 'private',
        title: body.title ?? 'Untitled',
        tags: body.tags ?? [],
        comment_policy: body.comment_policy ?? 'none',
        description: body.description ?? null,
        embedOrigins: body.embed_origins ?? current?.embedOrigins ?? [],
      } as PageState;
      return json(200, resource());
    },
    updatePublishedPage: r => {
      const body = r.body as { visibility?: string; access_gate?: { kind: string } | null; title?: string };
      if (body.visibility) current!.visibility = body.visibility;
      if (body.title) current!.title = body.title;
      if (body.access_gate !== undefined) current!.accessGate = body.access_gate && { kind: body.access_gate.kind };
      return json(200, resource());
    },
    restorePublishedPageVersion: () => json(200, resource()),
    deletePublishedPage: () => needsConfirmation(),
  };

  const call = vi.fn(async (op: OperationName, req: TransportRequest = {}) => {
    if (
      ![
        'getMe',
        'getPublishedPage',
        'downloadPublishedPageFile',
        'listPublishedPageShareLinks',
        'listPublishedPages',
        'listPublishedPageComments',
        'listPublishedPageCommentInbox',
      ].includes(op)
    )
      writes.push(op);
    const over = await overrides[op]?.(req);
    if (over) return over;
    const h = handlers[op];
    return h ? h(req) : json(501, { error: `${op} not faked` });
  });

  const blobs = mockBlobs();
  blobs.get.mockImplementation(async url => {
    const path = new URL(url).pathname.replace(`/pages/${PUBLIC_ID}/`, '');
    const f = current?.files.get(path);
    return f ? { status: 200, headers: {}, bytes: f.bytes } : { status: 404, headers: {}, bytes: new Uint8Array() };
  });
  blobs.put.mockImplementation(async (url, init) => {
    blobs.puts.push({ url, headers: init.headers ?? {}, body: init.body });
    const [, , id, ...rest] = new URL(url).pathname.split('/');
    drafts.get(id)?.puts.set(rest.join('/'), init.body);
    return { status: 200 };
  });

  return {
    ctx: makeCtx({ transport: { call }, blobs }),
    call,
    blobs,
    writes,
    overrides,
    drafts,
    occupied,
    /** The page as the fake now serves it. */
    page: () => current,
    text: (path: string) => new TextDecoder().decode(current!.files.get(path)!.bytes),
    detail,
  };
}

export async function connect(ctx: ToolContext) {
  const server = new McpServer({ name: 'test', version: '0.0.0' });
  registerBike4MindTools(server, ctx);
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

export const textOf = (r: { content: unknown }) => (r.content as { type: string; text: string }[])[0].text;
