import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ createConfirmation: vi.fn(), keyExists: vi.fn(), findFn: vi.fn() }));

vi.mock('@bike4mind/database/models/content/McpConfirmationModel', () => ({
  mcpConfirmationRepository: { create: m.createConfirmation },
}));
vi.mock('./publishedPageUrl', () => ({ absolutePublishUrl: (path: string) => `https://app.test${path}` }));
vi.mock('@bike4mind/database/models/auth/UserApiKeyModel', () => ({ UserApiKey: { exists: m.keyExists } }));
vi.mock('@bike4mind/database/models/ai/CallableFunctionModel', () => ({
  callableFunctionRepository: { findByIdForOwner: m.findFn },
}));

import { CONNECTOR_FUNCTION_DELETE_REFUSED, requestFunctionDeleteConfirmation } from './functionDeleteConfirmation';

const KEY = '64b7f0c2a1b2c3d4e5f60718';
const FN = '74b7f0c2a1b2c3d4e5f60719';
const request = () => requestFunctionDeleteConfirmation({ userId: 'u1', functionId: FN, credentialKeyId: KEY });

beforeEach(() => {
  vi.clearAllMocks();
  m.keyExists.mockResolvedValue({ _id: KEY });
  m.findFn.mockResolvedValue({ id: FN, slug: 'span' });
  m.createConfirmation.mockResolvedValue({ _id: 'conf-1', expiresAt: new Date('2026-12-16T01:00:00Z') });
});

describe('requestFunctionDeleteConfirmation', () => {
  it('freezes the delete of an owned function and throws the 202', async () => {
    await expect(request()).rejects.toMatchObject({
      statusCode: 202,
      additionalInfo: expect.objectContaining({ confirmation_id: 'conf-1' }),
    });
    expect(m.findFn).toHaveBeenCalledWith(FN, { ownerType: 'user', ownerKey: 'u1' });
    expect(m.createConfirmation).toHaveBeenCalledWith({
      userId: 'u1',
      credentialKeyId: KEY,
      operation: 'deleteFunction',
      publicId: null,
      frozen: { params: { functionId: FN } },
      summary: { title: 'span', to: 'private' },
    });
  });

  it('is a 404 for a function the user does not own', async () => {
    m.findFn.mockResolvedValue(null);
    await expect(request()).rejects.toMatchObject({ statusCode: 404 });
    expect(m.createConfirmation).not.toHaveBeenCalled();
  });

  it('refuses a connector', async () => {
    m.keyExists.mockResolvedValue(null);
    await expect(request()).rejects.toMatchObject({ statusCode: 403, message: CONNECTOR_FUNCTION_DELETE_REFUSED });
    expect(m.findFn).not.toHaveBeenCalled();
  });
});
