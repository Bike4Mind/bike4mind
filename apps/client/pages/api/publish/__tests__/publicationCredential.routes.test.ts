import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMocks } from 'node-mocks-http';
import {
  CreditHolderType,
  ForbiddenError,
  PUBLIC_SHARING_BLOCKED,
  PUBLIC_SHARING_BLOCKED_ERROR_CODE,
} from '@bike4mind/common';

// The legacy share-link mint and PATCH routes must hand an API key caller to the policy as a credential.
const m = vi.hoisted(() => ({ createShareLink: vi.fn(), updatePublishedPage: vi.fn() }));

type Handler = (req: unknown, res: unknown) => unknown;
vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const handlers: Record<string, Handler> = {};
    const chain = Object.assign((req: { method: string }, res: unknown) => handlers[req.method]?.(req, res), {
      use: () => chain,
      ...Object.fromEntries(
        ['get', 'post', 'patch', 'delete'].map(method => [
          method,
          (...fns: Handler[]) => ((handlers[method.toUpperCase()] = fns[fns.length - 1]), chain),
        ])
      ),
    });
    return chain;
  },
}));
vi.mock('@server/auth/assertOutboundActionAllowed', () => ({ outboundActionGate: () => () => undefined }));
vi.mock('@server/services/publish/shareLinks', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  createShareLink: m.createShareLink,
}));
vi.mock('@server/services/publish/managePublishedPages', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  updatePublishedPage: m.updatePublishedPage,
}));

import shareToken from '../[publicId]/share-token';
import publishedArtifact from '../artifacts/[id]';

const KEY = { billingOwnerType: CreditHolderType.Organization, organizationId: 'key-org' };
const call = async (handler: unknown, init: Record<string, unknown>, apiKeyInfo?: object) => {
  const { req, res } = createMocks(init as never);
  Object.assign(req, { user: { id: 'owner' }, ...(apiKeyInfo && { apiKeyInfo }) });
  await (handler as Handler)(req, res);
  return res;
};
const mint = (apiKeyInfo?: object) =>
  call(shareToken, { method: 'POST', query: { publicId: 'pub1' }, body: {} }, apiKeyInfo);
const patch = (apiKeyInfo?: object) =>
  call(publishedArtifact, { method: 'PATCH', query: { id: 'pub1' }, body: { visibility: 'public' } }, apiKeyInfo);

beforeEach(() => {
  vi.clearAllMocks();
  m.createShareLink.mockResolvedValue({ id: 'l1', shareToken: 't', shareUrl: 'u', shareLinks: [] });
  m.updatePublishedPage.mockResolvedValue({ publicId: 'pub1' });
});

describe.each([
  ['share-token POST', mint, m.createShareLink],
  ['artifacts/[id] PATCH', patch, m.updatePublishedPage],
])('%s', (_name, send, service) => {
  it('passes an API key caller as a credential with its billing org', async () => {
    await send(KEY);
    expect(service).toHaveBeenCalledWith(expect.objectContaining({ credential: { billingOrganizationId: 'key-org' } }));
  });

  it('passes no credential for a session', async () => {
    await send();
    expect(service).toHaveBeenCalledTimes(1);
    expect(service.mock.calls[0][0].credential).toBeUndefined();
  });

  it('leaves a policy refusal to the shared error handler, errorCode intact', async () => {
    const refusal = new ForbiddenError(PUBLIC_SHARING_BLOCKED, { errorCode: PUBLIC_SHARING_BLOCKED_ERROR_CODE });
    service.mockRejectedValueOnce(refusal);
    await expect(send(KEY)).rejects.toBe(refusal);
  });
});
