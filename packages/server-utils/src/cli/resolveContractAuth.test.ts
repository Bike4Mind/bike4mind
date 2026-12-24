import { describe, it, expect, vi, beforeEach } from 'vitest';
import { chatContract, executeToolContract, ApiKeyScope, ForbiddenError, UnauthorizedError } from '@bike4mind/common';

const verifyApiKey = vi.fn();
const verifyJwtToken = vi.fn();
vi.mock('./auth', () => ({
  verifyApiKey: (...args: unknown[]) => verifyApiKey(...args),
  verifyJwtToken: (...args: unknown[]) => verifyJwtToken(...args),
}));

import { resolveContractAuth } from './resolveContractAuth';
import { toApiKeyAuthError } from '../auth/apiKeyAuthFailure';

const headers = { authorization: 'Bearer b4m_live_key' };

describe('resolveContractAuth', () => {
  beforeEach(() => {
    verifyApiKey.mockReset().mockResolvedValue({ userId: 'u1' });
    verifyJwtToken.mockReset().mockResolvedValue({ id: 'u2' });
  });

  it('gates the api key on the contract-declared scopes (not verifyApiKey defaults)', async () => {
    await resolveContractAuth(headers, chatContract);
    expect(verifyApiKey).toHaveBeenCalledWith(headers, {
      requiredScopes: [ApiKeyScope.AI_CHAT, ApiKeyScope.AI_GENERATE],
    });
  });

  it('passes allowExchangeKeys through only when the caller sets it', async () => {
    await resolveContractAuth(headers, chatContract, { allowExchangeKeys: true });
    expect(verifyApiKey).toHaveBeenLastCalledWith(headers, expect.objectContaining({ allowExchangeKeys: true }));
    await resolveContractAuth(headers, chatContract);
    expect(verifyApiKey).toHaveBeenLastCalledWith(headers, expect.objectContaining({ allowExchangeKeys: undefined }));
  });

  it('passes allowMcpKeys through only when the caller sets it', async () => {
    await resolveContractAuth(headers, chatContract, { allowMcpKeys: true });
    expect(verifyApiKey).toHaveBeenLastCalledWith(headers, expect.objectContaining({ allowMcpKeys: true }));
    await resolveContractAuth(headers, chatContract);
    expect(verifyApiKey).toHaveBeenLastCalledWith(headers, expect.objectContaining({ allowMcpKeys: undefined }));
  });

  it('falls back to undefined requiredScopes when the contract declares none', async () => {
    // A synthetic apiKeyOrJwt contract with no scopes must not send an empty array
    // (verifyApiKey treats [] and its default differently).
    const scopeless = { ...chatContract, scopes: undefined };
    await resolveContractAuth(headers, scopeless);
    expect(verifyApiKey).toHaveBeenCalledWith(headers, { requiredScopes: undefined });
  });

  it('falls through to JWT when the api key is rejected', async () => {
    verifyApiKey.mockRejectedValueOnce(new Error('Invalid or expired API key'));
    const result = await resolveContractAuth(headers, chatContract);
    expect(result).toEqual({ method: 'jwt', userId: 'u2', user: { id: 'u2' } });
    expect(verifyJwtToken).toHaveBeenCalledWith('b4m_live_key', { requireApiAccess: true });
  });

  it('passes allowNativeAppSession to the JWT check on the apiKeyOrJwt path only when set', async () => {
    verifyApiKey.mockRejectedValue(new Error('Invalid or expired API key'));
    await resolveContractAuth(headers, chatContract, { allowNativeAppSession: true });
    expect(verifyJwtToken).toHaveBeenLastCalledWith('b4m_live_key', {
      requireApiAccess: true,
      allowNativeAppSession: true,
    });
    await resolveContractAuth(headers, chatContract);
    expect(verifyJwtToken).toHaveBeenLastCalledWith('b4m_live_key', { requireApiAccess: true });
  });

  it('passes allowNativeAppSession to the JWT check on the jwtOnly path only when set', async () => {
    const jwtOnly = { ...chatContract, auth: 'jwtOnly' as const };
    await resolveContractAuth(headers, jwtOnly, { allowNativeAppSession: true });
    expect(verifyJwtToken).toHaveBeenLastCalledWith('b4m_live_key', {
      requireApiAccess: true,
      allowNativeAppSession: true,
    });
    await resolveContractAuth(headers, jwtOnly);
    expect(verifyJwtToken).toHaveBeenLastCalledWith('b4m_live_key', { requireApiAccess: true });
    expect(verifyApiKey).not.toHaveBeenCalled();
  });

  it('surfaces a forbidden key owner over the JWT failure when both fail', async () => {
    const forbidden = new ForbiddenError('Account suspended');
    verifyApiKey.mockRejectedValueOnce(forbidden);
    verifyJwtToken.mockRejectedValueOnce(new UnauthorizedError('Invalid authorization token'));
    await expect(resolveContractAuth(headers, chatContract)).rejects.toBe(forbidden);
  });

  it('preserves a JWT lookup outage over a forbidden second credential', async () => {
    const unavailable = toApiKeyAuthError(
      Object.assign(new Error('connect ECONNREFUSED'), { name: 'MongoNetworkError' })
    );
    verifyApiKey.mockRejectedValueOnce(new ForbiddenError('API key does not have permission for this endpoint'));
    verifyJwtToken.mockRejectedValueOnce(unavailable);
    await expect(resolveContractAuth(headers, chatContract)).rejects.toBe(unavailable);
    expect(unavailable.statusCode).toBe(503);
  });

  it('still serves a valid JWT when the key owner is forbidden', async () => {
    verifyApiKey.mockRejectedValueOnce(new ForbiddenError('Account suspended'));
    const result = await resolveContractAuth(headers, chatContract);
    expect(result).toEqual({ method: 'jwt', userId: 'u2', user: { id: 'u2' } });
    expect(verifyJwtToken).toHaveBeenCalledWith('b4m_live_key', { requireApiAccess: true });
  });

  it('reports the JWT error when the key failure is not a 403', async () => {
    const jwtError = new Error('Invalid authorization token');
    verifyApiKey.mockRejectedValueOnce(new Error('Invalid or expired API key'));
    verifyJwtToken.mockRejectedValueOnce(jwtError);
    await expect(resolveContractAuth(headers, chatContract)).rejects.toBe(jwtError);
  });

  it('rethrows an infra failure from the key check without consulting JWT', async () => {
    const unavailable = toApiKeyAuthError(
      Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:27017'), { name: 'MongoNetworkError' })
    );
    verifyApiKey.mockRejectedValueOnce(unavailable);
    await expect(resolveContractAuth(headers, chatContract)).rejects.toBe(unavailable);
    expect(unavailable.statusCode).toBe(503);
    expect(verifyJwtToken).not.toHaveBeenCalled();
  });

  it('runs JWT only for a jwtOnly contract, never touching verifyApiKey', async () => {
    const result = await resolveContractAuth(headers, executeToolContract);
    expect(verifyApiKey).not.toHaveBeenCalled();
    expect(result).toEqual({ method: 'jwt', userId: 'u2', user: { id: 'u2' } });
    expect(verifyJwtToken).toHaveBeenCalledWith('b4m_live_key', { requireApiAccess: true });
  });
});
