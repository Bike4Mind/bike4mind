import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@client/app/contexts/ApiContext', () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn() } }));
vi.mock('axios', async importOriginal => {
  const actual = await importOriginal<typeof import('axios')>();
  return { ...actual, default: { ...actual.default, put: vi.fn().mockResolvedValue({}) } };
});

import { api } from '@client/app/contexts/ApiContext';
import {
  artifactBundlePublisher,
  buildArtifactPublishWiring,
  fabFilePublisher,
  findOfficialPost,
  isNotOrgPublisherError,
  replyPublisher,
} from './publishApi';

const post = vi.mocked(api.post);
const OFFICIAL = { tier: 'organization', scopeId: 'org-1', publishedAs: 'organization', visibility: 'public' };

describe('publishing as an organization', () => {
  beforeEach(() => {
    post.mockReset().mockResolvedValue({ data: { draftId: 'd', uploadUrls: [], publicId: 'p', url: '/p/x' } });
  });

  it.each([
    ['reply', () => replyPublisher({ reply: { sessionId: 's', messageId: 'm' } })],
    ['file', () => fabFilePublisher({ file: { fabFileId: 'f' } })],
  ] as const)('sends the organization with a %s', async (_kind, publisher) => {
    await publisher()('public', { mode: 'new', officialOrgId: 'org-1' });
    expect(post.mock.calls[0][1]).toMatchObject(OFFICIAL);
  });

  it('sends the organization with an artifact and keeps its derived address, so publishing again adds a version', async () => {
    const publish = artifactBundlePublisher({
      artifactId: 'a1',
      type: 'html',
      title: 'My post',
      content: '<p>Hi</p>',
      userId: 'me',
    });
    await publish('public', { mode: 'new', existingSlug: 'my-personal-page', officialOrgId: 'org-1' }).catch(() => {});
    await publish('public', { mode: 'new', officialOrgId: 'org-1' }).catch(() => {});
    const uploads = post.mock.calls.filter(([url]) => String(url).endsWith('/upload-url')).map(([, body]) => body);
    expect(uploads).toHaveLength(2);
    expect(uploads[0]).toMatchObject(OFFICIAL);
    expect(uploads[0]).not.toMatchObject({ slug: 'my-personal-page' });
    expect((uploads[0] as { slug: string }).slug).toBe((uploads[1] as { slug: string }).slug);
  });

  it('updates a converted post at the address it has now', async () => {
    const publish = artifactBundlePublisher({
      artifactId: 'a1',
      type: 'html',
      title: 'My post',
      content: '<p>Hi</p>',
      userId: 'me',
    });
    await publish('public', { mode: 'update', existingSlug: 'launch', officialOrgId: 'org-1' }).catch(() => {});
    const upload = post.mock.calls.find(([url]) => String(url).endsWith('/upload-url'))![1];
    expect(upload).toMatchObject({ ...OFFICIAL, slug: 'launch' });
  });

  it('looks up the existing post at the same address the publish uses', async () => {
    const get = vi.mocked(api.get).mockResolvedValue({ data: { artifacts: [] } });
    const input = { artifactId: 'a1', type: 'html', title: 'My post', content: '<p>Hi</p>', userId: 'me' } as const;
    const wiring = buildArtifactPublishWiring(input);
    expect(await wiring.resolveOfficialPost('org-1')).toBeNull();
    await wiring.publish('public', { mode: 'new', officialOrgId: 'org-1' }).catch(() => {});
    const upload = post.mock.calls.find(([url]) => String(url).endsWith('/upload-url'))![1] as { slug: string };
    expect(get).toHaveBeenCalledWith('/api/publish/artifacts', {
      params: { officialOrgId: 'org-1', slug: upload.slug, sourceArtifactId: 'a1' },
    });
  });

  it('reports a failed lookup instead of answering that there is no post', async () => {
    vi.mocked(api.get).mockRejectedValueOnce(new Error('offline'));
    await expect(findOfficialPost('org-1', { sourceMessageId: 'm' })).rejects.toThrow('offline');
  });

  it('sends no publisher for an ordinary page', async () => {
    await replyPublisher({ reply: { sessionId: 's', messageId: 'm' } })('public', { mode: 'new' });
    expect(post.mock.calls[0][1]).not.toHaveProperty('publishedAs');
  });
});

describe('isNotOrgPublisherError', () => {
  const refusal = (data: object) => Object.assign(new Error('refused'), { isAxiosError: true, response: { data } });

  it.each(['code', 'errorCode'])('reads the refusal from `%s`', field => {
    expect(isNotOrgPublisherError(refusal({ [field]: 'not_org_publisher' }))).toBe(true);
    expect(isNotOrgPublisherError(refusal({ [field]: 'forbidden' }))).toBe(false);
  });
});
