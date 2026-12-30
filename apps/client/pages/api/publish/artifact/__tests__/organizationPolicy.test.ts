import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMocks } from 'node-mocks-http';
import { CreditHolderType, ForbiddenError } from '@bike4mind/common';

const mocks = vi.hoisted(() => ({ policy: vi.fn(), upload: vi.fn(), download: vi.fn(), findOne: vi.fn() }));
vi.mock('@server/services/publish/formerAddress', async importOriginal => ({
  ...(await importOriginal<typeof import('@server/services/publish/formerAddress')>()),
  findPostByFormerAddress: async () => null,
  resolveAddressUse: async () => ({ kind: 'ordinary' }),
}));
vi.mock('@server/auth/assertOutboundActionAllowed', () => ({ outboundActionGate: () => () => undefined }));
vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => ({ post: (...handlers: unknown[]) => handlers.at(-1) }),
}));
vi.mock('@server/services/publish/organizationPolicy', () => ({ assertPublicationPublicLink: mocks.policy }));
vi.mock('@bike4mind/database', () => ({ PublishedArtifact: { findOne: mocks.findOne } }));
vi.mock('@bike4mind/server-utils/utils/storage/index', () => ({
  getPublishedArtifactsStorage: () => ({ upload: mocks.upload, download: mocks.download }),
}));
vi.mock('@server/services/publish', () => ({
  checkScopePermission: async () => ({ ok: true }),
  resolveVisibility: (_tier: string, visibility: string) => ({ ok: true, visibility }),
  validateBundle: () => ({ valid: true, violations: [] }),
  mayRepublishSlug: (ownerId: string, user: { id: string; isAdmin?: boolean }) => ownerId === user.id || !!user.isAdmin,
}));
import uploadUrl from '../upload-url';
import finalize from '../finalize';

const draftId = '33333333-3333-4333-8333-333333333333';
const draft = {
  draftId,
  createdAt: new Date().toISOString(),
  createdBy: 'owner',
  tier: 'user',
  scopeId: 'owner',
  slug: 'artifact',
  title: 'Artifact',
  visibility: 'public',
  source: { kind: 'bundle', artifactId: 'bound-artifact' },
  files: [{ path: 'index.html', size: 10, mimeType: 'text/html' }],
};
beforeEach(() => {
  vi.clearAllMocks();
  mocks.policy.mockRejectedValue(new ForbiddenError('Your organization does not allow public links for this content.'));
  mocks.download.mockResolvedValue(Buffer.from(JSON.stringify(draft)));
  mocks.findOne.mockReturnValue({ select: () => ({ lean: async () => null }) });
});
type Handler = (req: unknown, res: unknown) => Promise<void>;
const send = async (handler: unknown, body: unknown, request: Record<string, unknown>) => {
  const { req, res } = createMocks({ method: 'POST', body });
  Object.assign(req, request);
  await expect((handler as Handler)(req, res)).rejects.toMatchObject({ statusCode: 403 });
};
const routes = [
  ['upload-url', uploadUrl, draft],
  ['finalize', finalize, { draftId }],
] as const;
describe('publication API organization restrictions', () => {
  it.each(routes)(
    'refuses %s before publication writes, even in personal target scope',
    async (_name, handler, body) => {
      await send(handler, body, { user: { id: 'owner' } });
      expect(mocks.policy).toHaveBeenCalledWith(
        expect.objectContaining({ source: { kind: 'bundle', artifactId: 'bound-artifact' } })
      );
      expect(mocks.upload).not.toHaveBeenCalled();
    }
  );

  it.each(routes)('%s passes an API key credential to the policy', async (_name, handler, body) => {
    await send(handler, body, {
      user: { id: 'owner' },
      apiKeyInfo: { billingOwnerType: CreditHolderType.Organization, organizationId: 'key-org' },
    });
    expect(mocks.policy).toHaveBeenCalledWith(
      expect.objectContaining({ ownerId: 'owner', credential: { billingOrganizationId: 'key-org' } })
    );
  });

  it.each(routes)('%s passes no credential for a session', async (_name, handler, body) => {
    await send(handler, body, { user: { id: 'owner' } });
    expect(mocks.policy).toHaveBeenCalledWith(expect.objectContaining({ credential: undefined }));
  });

  it.each(routes)(
    "%s checks the existing page owner's orgs when an admin republishes",
    async (_name, handler, body) => {
      mocks.findOne.mockReturnValue({ select: () => ({ lean: async () => ({ ownerId: 'page-owner' }) }) });
      await send(handler, body, { user: { id: 'owner', isAdmin: true }, apiKeyInfo: {} });
      expect(mocks.policy).toHaveBeenCalledWith(
        expect.objectContaining({ ownerId: 'page-owner', credential: { billingOrganizationId: null } })
      );
    }
  );
});
