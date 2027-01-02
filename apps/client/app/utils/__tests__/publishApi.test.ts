import { createHash } from 'node:crypto';
import { describe, it, expect, beforeEach, vi } from 'vitest';

// Mock the API client so we can drive/inspect the 3-step publish flow without a network.
vi.mock('@client/app/contexts/ApiContext', () => ({
  api: { get: vi.fn(), post: vi.fn() },
}));

import type { ArtifactType } from '@bike4mind/common';
import { api } from '@client/app/contexts/ApiContext';
import {
  publishArtifactBundle,
  findPublishedByArtifact,
  artifactBundlePublisher,
  buildArtifactPublishWiring,
  publishReply,
  publishFabFile,
  replyPublisher,
  fabFilePublisher,
} from '../publishApi';

const apiGet = api.get as unknown as ReturnType<typeof vi.fn>;
const apiPost = api.post as unknown as ReturnType<typeof vi.fn>;

// Derived slugs end in the first 8 hex chars of sha256(artifactId). 'chronosphere-artifa' below is
// the LEGACY (id-prefix) shape, kept where a test pins an existing publication's slug.
const ID_HASH = createHash('sha256').update('artifact_abcdef123456').digest('hex').slice(0, 8);
const DERIVED = `chronosphere-${ID_HASH}`;
const DERIVED_V2 = `chronosphere-v2-${ID_HASH}`;

const DRAFT = {
  draftId: 'draft-1',
  uploadUrls: [{ path: 'index.html', url: 'https://s3.example/put', expiresAt: 'x' }],
};
const RESULT = {
  publicId: 'pub-1',
  url: '/p/u/u1/chronosphere-abc123',
  tier: 'user',
  scopeId: 'u1',
  slug: 'chronosphere-abc123',
  visibility: 'public',
  publishedAt: '2026-01-01T00:00:00.000Z',
};

/** Wire api.post to resolve the upload-url draft then the finalize result. */
function wirePublishPosts() {
  apiPost.mockImplementation((url: string) => {
    if (url === '/api/publish/artifact/upload-url') return Promise.resolve({ data: DRAFT });
    if (url === '/api/publish/artifact/finalize') return Promise.resolve({ data: RESULT });
    return Promise.resolve({ data: {} });
  });
}

/** The slug sent to upload-url (what finalize upserts on). */
function uploadedSlug(): string {
  const call = apiPost.mock.calls.find(c => c[0] === '/api/publish/artifact/upload-url');
  return (call?.[1] as { slug: string }).slug;
}

/** The `source.artifactId` sent to upload-url (persisted as the publication's linkage). */
function uploadedSourceArtifactId(): string | undefined {
  const call = apiPost.mock.calls.find(c => c[0] === '/api/publish/artifact/upload-url');
  return (call?.[1] as { source?: { artifactId?: string } }).source?.artifactId;
}

/** The {tier, scopeId} sent to upload-url (the scope finalize upserts the publication under). */
function uploadedScope(): { tier: string; scopeId: string } {
  const call = apiPost.mock.calls.find(c => c[0] === '/api/publish/artifact/upload-url');
  const body = call?.[1] as { tier: string; scopeId: string };
  return { tier: body.tier, scopeId: body.scopeId };
}

beforeEach(() => {
  vi.clearAllMocks();
  // S3 PUT in step 2.
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200 }));
});

/** The `source` sent to upload-url and the body PUT to S3 as index.html. */
function uploadedSourceAndBody(): { source: Record<string, unknown>; body: string; size: number } {
  const call = apiPost.mock.calls.find(c => c[0] === '/api/publish/artifact/upload-url');
  const draft = call?.[1] as { source: Record<string, unknown>; files: Array<{ size: number }> };
  const put = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
  return { source: draft.source, body: (put[1] as { body: string }).body, size: draft.files[0].size };
}

describe('publishArtifactBundle raw upload', () => {
  const RENDERED_TYPES: ArtifactType[] = ['html', 'svg', 'code', 'python', 'mermaid', 'recharts', 'react'];

  it.each(RENDERED_TYPES)('uploads %s content untouched and lets finalize render it', async type => {
    wirePublishPosts();
    // Surrounding whitespace is part of the published page, so it must reach the server as-is.
    const content = '\n  <p>x & y</p>\n';
    await publishArtifactBundle({ artifactId: 'artifact_abcdef123456', type, content, title: 'T', userId: 'u1' });

    const { source, body, size } = uploadedSourceAndBody();
    expect(source.artifactType).toBe(type);
    expect(body).toBe(content);
    expect(size).toBe(new TextEncoder().encode(content).length);
  });

  it('sends a multi-file react entry as one JSON upload with its siblings named', async () => {
    wirePublishPosts();
    await publishArtifactBundle({
      artifactId: 'artifact_abcdef123456',
      type: 'react',
      content: 'import B from "./B"; export default B;',
      title: 'T',
      userId: 'u1',
      reactFiles: { B: 'export default () => null;' },
    });

    const { source, body } = uploadedSourceAndBody();
    expect(source).toMatchObject({ artifactType: 'react', reactSiblings: ['B'] });
    expect(JSON.parse(body)).toEqual({
      entry: 'import B from "./B"; export default B;',
      files: { B: 'export default () => null;' },
    });
  });
});

describe('publishArtifactBundle', () => {
  it('derives the slug from title + artifact id when no slug override is given', async () => {
    wirePublishPosts();
    await publishArtifactBundle({
      artifactId: 'artifact_abcdef123456',
      type: 'react',
      content: 'export default () => null;',
      title: 'Chronosphere',
      userId: 'u1',
    });
    // slugify('Chronosphere') + '-' + first 8 hex chars of sha256(artifact id)
    expect(uploadedSlug()).toBe(DERIVED);
  });

  it('derives different slugs for two same-titled artifacts (ids share the artifact_ prefix)', async () => {
    wirePublishPosts();
    const publish = (artifactId: string) =>
      publishArtifactBundle({
        artifactId,
        type: 'react',
        content: 'export default () => null;',
        title: 'Chronosphere',
        userId: 'u1',
      });
    await publish('artifact_aaaaaa111111');
    await publish('artifact_bbbbbb222222');
    const slugs = apiPost.mock.calls
      .filter(c => c[0] === '/api/publish/artifact/upload-url')
      .map(c => (c[1] as { slug: string }).slug);
    // A shared slug would make finalize upsert artifact B onto artifact A's live page.
    expect(slugs[0]).not.toBe(slugs[1]);
  });

  it('uses the slug override verbatim (lands a new version on the existing publication)', async () => {
    wirePublishPosts();
    await publishArtifactBundle({
      artifactId: 'artifact_abcdef123456',
      type: 'react',
      content: 'export default () => null;',
      // A drifted title would normally change the derived slug...
      title: 'Chronosphere DELUXE EDITION!!!',
      userId: 'u1',
      slug: 'chronosphere-artifa',
    });
    // ...but the override pins it to the original publication's slug.
    expect(uploadedSlug()).toBe('chronosphere-artifa');
  });

  it('throws on empty content without calling the API', async () => {
    await expect(
      publishArtifactBundle({ artifactId: 'a', type: 'react', content: '   ', title: 'X', userId: 'u1' })
    ).rejects.toThrow(/no content/i);
    expect(apiPost).not.toHaveBeenCalled();
  });

  it('appends a discriminator to the derived slug when forceUniqueSlug is set (publish-as-new)', async () => {
    wirePublishPosts();
    await publishArtifactBundle({
      artifactId: 'artifact_abcdef123456',
      type: 'react',
      content: 'export default () => null;',
      title: 'Chronosphere',
      userId: 'u1',
      // Publish-as-new of an already-published artifact -> guarantee a slug distinct from
      // every prior publication (not just the most-recent one).
      forceUniqueSlug: true,
    });
    expect(uploadedSlug()).not.toBe(DERIVED);
    // Derived slug + '-' + up to 6 base-36 chars, staying within SlugSchema's 64-char cap.
    expect(uploadedSlug()).toMatch(new RegExp(`^${DERIVED}-[a-z0-9]{1,6}$`));
    expect(uploadedSlug().length).toBeLessThanOrEqual(64);
  });

  it('ignores forceUniqueSlug when an explicit slug is given (that is the update path)', async () => {
    wirePublishPosts();
    await publishArtifactBundle({
      artifactId: 'artifact_abcdef123456',
      type: 'react',
      content: 'export default () => null;',
      title: 'Chronosphere',
      userId: 'u1',
      slug: 'chronosphere-artifa',
      forceUniqueSlug: true,
    });
    expect(uploadedSlug()).toBe('chronosphere-artifa');
  });

  it('does not discriminate the derived slug without forceUniqueSlug (first-ever publish)', async () => {
    wirePublishPosts();
    await publishArtifactBundle({
      artifactId: 'artifact_abcdef123456',
      type: 'react',
      content: 'export default () => null;',
      title: 'Chronosphere',
      userId: 'u1',
    });
    expect(uploadedSlug()).toBe(DERIVED);
  });

  it('defaults to user tier scoped to the user id when no scope is given', async () => {
    wirePublishPosts();
    await publishArtifactBundle({
      artifactId: 'artifact_abcdef123456',
      type: 'react',
      content: 'export default () => null;',
      title: 'Chronosphere',
      userId: 'u1',
    });
    expect(uploadedScope()).toEqual({ tier: 'user', scopeId: 'u1' });
  });

  it('publishes under an explicit org tier + scope when provided', async () => {
    wirePublishPosts();
    await publishArtifactBundle({
      artifactId: 'artifact_abcdef123456',
      type: 'react',
      content: 'export default () => null;',
      title: 'Chronosphere',
      userId: 'u1',
      tier: 'organization',
      scopeId: 'org_42',
    });
    expect(uploadedScope()).toEqual({ tier: 'organization', scopeId: 'org_42' });
  });

  /** An axios-shaped 403 for a slug another user owns. */
  const slugOwnedByOther = () =>
    Object.assign(new Error('Request failed with status code 403'), {
      isAxiosError: true,
      response: { status: 403, data: { error: 'Only the owner can republish this slug', code: 'slug_owned_by_other' } },
    });

  it('retries a DERIVED slug with a unique suffix when another user owns it', async () => {
    wirePublishPosts();
    apiPost.mockImplementationOnce(() => Promise.reject(slugOwnedByOther()));
    const result = await publishArtifactBundle({
      artifactId: 'artifact_abcdef123456',
      type: 'react',
      content: 'export default () => null;',
      title: 'Chronosphere',
      userId: 'u1',
    });
    const slugs = apiPost.mock.calls
      .filter(c => c[0] === '/api/publish/artifact/upload-url')
      .map(c => (c[1] as { slug: string }).slug);
    expect(slugs).toHaveLength(2);
    expect(slugs[0]).toBe(DERIVED);
    expect(slugs[1]).toMatch(new RegExp(`^${DERIVED}-[a-z0-9]{6}$`));
    expect(result).toEqual(RESULT);
  });

  it.each([
    [
      'a 403 without the owner code',
      () =>
        Object.assign(new Error('forbidden'), {
          isAxiosError: true,
          response: { status: 403, data: { error: 'nope' } },
        }),
    ],
    ['a network error', () => new Error('Network Error')],
  ])('does not retry a derived slug on %s', async (_label, makeErr) => {
    wirePublishPosts();
    apiPost.mockImplementationOnce(() => Promise.reject(makeErr()));
    await expect(
      publishArtifactBundle({
        artifactId: 'artifact_abcdef123456',
        type: 'react',
        content: 'export default () => null;',
        title: 'Chronosphere',
        userId: 'u1',
      })
    ).rejects.toThrow();
    expect(apiPost.mock.calls.filter(c => c[0] === '/api/publish/artifact/upload-url')).toHaveLength(1);
  });

  it('does not finalize when the retried slug is also refused', async () => {
    wirePublishPosts();
    apiPost.mockImplementationOnce(() => Promise.reject(slugOwnedByOther()));
    apiPost.mockImplementationOnce(() => Promise.reject(slugOwnedByOther()));
    await expect(
      publishArtifactBundle({
        artifactId: 'artifact_abcdef123456',
        type: 'react',
        content: 'export default () => null;',
        title: 'Chronosphere',
        userId: 'u1',
      })
    ).rejects.toMatchObject({ response: { status: 403 } });
    expect(apiPost.mock.calls.filter(c => c[0] === '/api/publish/artifact/finalize')).toHaveLength(0);
  });

  it('surfaces the refusal for a PINNED slug instead of publishing a different page', async () => {
    wirePublishPosts();
    apiPost.mockImplementationOnce(() => Promise.reject(slugOwnedByOther()));
    await expect(
      publishArtifactBundle({
        artifactId: 'artifact_abcdef123456',
        type: 'react',
        content: 'export default () => null;',
        title: 'Chronosphere',
        userId: 'u1',
        slug: 'chronosphere-artifa',
      })
    ).rejects.toMatchObject({ response: { status: 403 } });
    expect(apiPost.mock.calls.filter(c => c[0] === '/api/publish/artifact/upload-url')).toHaveLength(1);
  });
});

describe('findPublishedByArtifact', () => {
  it('queries by sourceArtifactId and returns the first (most recent) match', async () => {
    const match = { publicId: 'pub-1', slug: 'chronosphere-artifa', title: 'Chronosphere', versionsCount: 2 };
    apiGet.mockResolvedValue({ data: { artifacts: [match, { publicId: 'pub-0' }] } });

    const found = await findPublishedByArtifact('artifact_abcdef123456');

    expect(apiGet).toHaveBeenCalledWith(
      '/api/publish/artifacts?sourceArtifactId=artifact_abcdef123456&includeConverted=true'
    );
    expect(found).toEqual(match);
  });

  it('returns null when there is no match', async () => {
    apiGet.mockResolvedValue({ data: { artifacts: [] } });
    expect(await findPublishedByArtifact('artifact_x')).toBeNull();
  });

  it('degrades to null on a lookup failure instead of throwing (never blocks publishing)', async () => {
    apiGet.mockRejectedValue(new Error('network down'));
    await expect(findPublishedByArtifact('artifact_x')).resolves.toBeNull();
  });
});

describe('artifactBundlePublisher', () => {
  const baseInput = {
    artifactId: 'artifact_abcdef123456',
    type: 'react' as const,
    content: 'export default () => null;',
    title: 'Chronosphere v2',
    userId: 'u1',
  };

  it('reuses the existing slug in "update" mode (lands a new version)', async () => {
    wirePublishPosts();
    const publish = artifactBundlePublisher(baseInput);

    await publish('public', { mode: 'update', existingSlug: 'chronosphere-artifa' });

    // Update mode pins the upsert to the existing slug -> finalize appends a version,
    // even though the drifted title would otherwise derive DERIVED_V2.
    expect(uploadedSlug()).toBe('chronosphere-artifa');
  });

  it('in "new" mode with a prior publication, forces a unique (discriminated) slug', async () => {
    wirePublishPosts();
    const publish = artifactBundlePublisher(baseInput);

    await publish('public', { mode: 'new', existingSlug: 'chronosphere-v2-artifa' });

    // Publish-as-new must never reuse the existing slug, or finalize would upsert a version
    // onto it instead of creating a separate page.
    expect(uploadedSlug()).not.toBe(DERIVED_V2);
    expect(uploadedSlug()).toMatch(new RegExp(`^${DERIVED_V2}-[a-z0-9]{1,6}$`));
  });

  it('in "new" mode, never lands on the ORIGINAL slug even after prior forks (multi-publish)', async () => {
    wirePublishPosts();
    const publish = artifactBundlePublisher(baseInput);

    // Reproduces the multi-publish sequence: a prior "publish as new" already created
    // 'chronosphere-v2-artifa-abc12', so the dialog now surfaces THAT as the most-recent
    // existing slug. The derived slug (DERIVED_V2) must still be discriminated
    // otherwise it would collide with the ORIGINAL publication and append a version to it.
    await publish('public', { mode: 'new', existingSlug: 'chronosphere-v2-artifa-abc12' });

    expect(uploadedSlug()).not.toBe(DERIVED_V2);
    expect(uploadedSlug()).not.toBe('chronosphere-v2-artifa-abc12');
    expect(uploadedSlug()).toMatch(new RegExp(`^${DERIVED_V2}-[a-z0-9]{1,6}$`));
  });

  it('derives a fresh slug when called with no options (plain share)', async () => {
    wirePublishPosts();
    const publish = artifactBundlePublisher(baseInput);

    await publish('public');

    expect(uploadedSlug()).toBe(DERIVED_V2);
  });

  it('publishes an org-tier page (scopeId = org id) in the organization the dialog named', async () => {
    wirePublishPosts();
    const publish = artifactBundlePublisher(baseInput);

    await publish('organization', { mode: 'new', organizationId: 'org_42' });

    // Org visibility must land a real org-tier page - a user-tier page with org visibility
    // would 403 for org members (its scopeId is the user id, never the viewer's org id).
    expect(uploadedScope()).toEqual({ tier: 'organization', scopeId: 'org_42' });
  });

  it('keeps public/private on the user tier even when an organization is named', async () => {
    wirePublishPosts();
    const publish = artifactBundlePublisher(baseInput);

    await publish('public', { mode: 'new', organizationId: 'org_42' });

    expect(uploadedScope()).toEqual({ tier: 'user', scopeId: 'u1' });
  });

  it('refuses org visibility without an organization, before uploading anything', async () => {
    wirePublishPosts();
    const publish = artifactBundlePublisher(baseInput);

    await expect(publish('organization')).rejects.toThrow('Choose an organization');
    expect(apiPost).not.toHaveBeenCalled();
  });

  it('discriminates publish-as-new slugs even within the SAME millisecond (random tail)', async () => {
    // Freeze the clock so the timestamp component is identical for both publishes - the
    // discriminator must still diverge, proving it does not rely on time alone.
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    try {
      const publish = artifactBundlePublisher(baseInput);

      wirePublishPosts();
      await publish('public', { mode: 'new', existingSlug: 'chronosphere-v2-artifa' });
      const first = uploadedSlug();

      vi.clearAllMocks();
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200 }));
      wirePublishPosts();
      await publish('public', { mode: 'new', existingSlug: 'chronosphere-v2-artifa' });
      const second = uploadedSlug();

      expect(first).not.toBe(second);
      expect(first).toMatch(new RegExp(`^${DERIVED_V2}-[a-z0-9]{6}$`));
      expect(second).toMatch(new RegExp(`^${DERIVED_V2}-[a-z0-9]{6}$`));
    } finally {
      nowSpy.mockRestore();
    }
  });
});

describe('buildArtifactPublishWiring — id stability', () => {
  // Regression guard for the full-viewer id-drift bug: the update-existing LOOKUP and the
  // PUBLISH must key on the SAME artifact id. Both publish surfaces (the chat artifact card
  // in ArtifactGallery and the full viewer in KnowledgeViewer) route through this one helper,
  // so pinning it here covers both - a drifted id would miss the lookup AND corrupt the
  // persisted source.artifactId.
  it('keys resolveExisting and publish on the SAME id', async () => {
    apiGet.mockResolvedValue({ data: { artifacts: [] } });
    wirePublishPosts();

    const wiring = buildArtifactPublishWiring({
      artifactId: 'artifact_stable_id_123',
      type: 'html',
      content: '<p>hello</p>',
      title: 'Stable',
      userId: 'u1',
    });

    await wiring.resolveExisting();
    await wiring.publish('public');

    // Lookup queried the id...
    expect(apiGet).toHaveBeenCalledWith(
      '/api/publish/artifacts?sourceArtifactId=artifact_stable_id_123&includeConverted=true'
    );
    // ...and the published bundle persisted the SAME id as its source linkage.
    expect(uploadedSourceArtifactId()).toBe('artifact_stable_id_123');
  });

  it('propagates the resolveExisting lookup result (drives update-vs-new)', async () => {
    const existing = { publicId: 'pub-1', slug: 'stable-artifa', title: 'Stable', versionsCount: 2 };
    apiGet.mockResolvedValue({ data: { artifacts: [existing] } });

    const wiring = buildArtifactPublishWiring({
      artifactId: 'artifact_stable_id_123',
      type: 'html',
      content: '<p>hello</p>',
      title: 'Stable',
      userId: 'u1',
    });

    expect(await wiring.resolveExisting()).toEqual(existing);
  });
});

/** The JSON body posted to a given publish endpoint (reply/fabfile skip the S3 dance). */
function postedBodyTo(url: string): Record<string, unknown> {
  const call = apiPost.mock.calls.find(c => c[0] === url);
  return (call?.[1] as Record<string, unknown>) ?? {};
}

describe('publishReply / publishFabFile - scope pass-through', () => {
  beforeEach(() => {
    apiPost.mockResolvedValue({ data: { ...RESULT, url: '/p/r/pub-1' } });
  });

  it('publishReply forwards tier + scopeId to the reply endpoint', async () => {
    await publishReply({ sessionId: 's1', messageId: 'm1', tier: 'organization', scopeId: 'org_42' });
    const body = postedBodyTo('/api/publish/reply');
    expect(body.tier).toBe('organization');
    expect(body.scopeId).toBe('org_42');
  });

  it('publishReply omits tier/scopeId when not given (server defaults to user tier)', async () => {
    await publishReply({ sessionId: 's1', messageId: 'm1' });
    const body = postedBodyTo('/api/publish/reply');
    expect(body.tier).toBeUndefined();
    expect(body.scopeId).toBeUndefined();
  });

  it('publishFabFile forwards tier + scopeId to the fabfile endpoint', async () => {
    await publishFabFile({ fabFileId: 'f1', tier: 'organization', scopeId: 'org_42' });
    const body = postedBodyTo('/api/publish/fabfile');
    expect(body.tier).toBe('organization');
    expect(body.scopeId).toBe('org_42');
  });
});

describe('replyPublisher / fabFilePublisher - org-tier mapping', () => {
  beforeEach(() => {
    apiPost.mockResolvedValue({ data: { ...RESULT, url: '/p/r/pub-1' } });
  });

  it('replyPublisher maps org visibility to an org-tier page (scopeId = org id)', async () => {
    const publish = replyPublisher({ sessionId: 's1', messageId: 'm1' });
    await publish('organization', { mode: 'new', organizationId: 'org_42' });
    const body = postedBodyTo('/api/publish/reply');
    // Org visibility must land a real org-tier page - a user-tier record with org visibility
    // would 403 org members (its scopeId is the user id, never the viewer's org id).
    expect(body).toMatchObject({ visibility: 'organization', tier: 'organization', scopeId: 'org_42' });
  });

  it('replyPublisher keeps public on the user tier even in a Team context', async () => {
    const publish = replyPublisher({ sessionId: 's1', messageId: 'm1' });
    await publish('public', { mode: 'new', organizationId: 'org_42' });
    const body = postedBodyTo('/api/publish/reply');
    expect(body.visibility).toBe('public');
    expect(body.tier).toBeUndefined();
    expect(body.scopeId).toBeUndefined();
  });

  it('refuses org visibility without an organization rather than publishing a personal page', async () => {
    const publish = replyPublisher({ sessionId: 's1', messageId: 'm1' });
    await expect(publish('organization')).rejects.toThrow('Choose an organization');
    expect(apiPost).not.toHaveBeenCalled();
  });

  it('fabFilePublisher maps org visibility to an org-tier page (scopeId = org id)', async () => {
    const publish = fabFilePublisher({ fabFileId: 'f1' });
    await publish('organization', { mode: 'new', organizationId: 'org_42' });
    const body = postedBodyTo('/api/publish/fabfile');
    expect(body).toMatchObject({ visibility: 'organization', tier: 'organization', scopeId: 'org_42' });
  });

  it('fabFilePublisher keeps public on the user tier even in a Team context', async () => {
    const publish = fabFilePublisher({ fabFileId: 'f1' });
    await publish('public', { mode: 'new', organizationId: 'org_42' });
    const body = postedBodyTo('/api/publish/fabfile');
    expect(body.tier).toBeUndefined();
    expect(body.scopeId).toBeUndefined();
  });
});

/**
 * Publishing is the point of no return - the wiring is the single choke point every
 * artifact publish surface routes through, so the completeness check lives here rather
 * than in each dialog caller.
 */
describe('buildArtifactPublishWiring - incomplete-artifact warning', () => {
  const wiringFor = (content: string, type = 'html') =>
    buildArtifactPublishWiring({ artifactId: 'a1', type, content, title: 'T', userId: 'u1' });

  it('warns when the artifact body is stubbed with placeholder comments', () => {
    const elided = `<html><body><div id="board"></div><script>
      // ... (same JS as the working artifact for interactivity)
      function init() { renderBoard(); }
      init();
    </script></body></html>`;

    expect(wiringFor(elided).incompleteWarning).toMatch(/placeholder/i);
  });

  it('stays silent for a complete artifact', () => {
    const complete = `<html><body><div id="board"></div><script>
      function renderBoard() { document.getElementById('board').textContent = 'ok'; }
      function init() { renderBoard(); }
      init();
    </script></body></html>`;

    expect(wiringFor(complete).incompleteWarning).toBeUndefined();
  });

  it('still returns a usable publish wiring when it warns', () => {
    const wiring = wiringFor('<html><body><!-- rest of the sections omitted --></body></html>');

    expect(wiring.incompleteWarning).toBeDefined();
    expect(typeof wiring.publish).toBe('function');
    expect(typeof wiring.resolveExisting).toBe('function');
  });
});
