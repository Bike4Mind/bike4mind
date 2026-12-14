import { describe, expect, it } from 'vitest';
import { mockTransport } from '../testUtils';
import { readCaller } from './caller';
import type { TransportResponse } from './types';

const reply = (res: TransportResponse) => mockTransport(async () => res);

describe('readCaller', () => {
  it('reads the key scopes from the header on a 200', async () => {
    const transport = reply({ status: 200, headers: { 'x-api-key-scopes': 'notebooks:read, ai:chat' }, json: {} });
    expect(await readCaller(transport)).toEqual({ scopes: ['notebooks:read', 'ai:chat'] });
    expect(transport.call).toHaveBeenCalledWith('getMe', { signal: undefined });
  });

  it('reads the header on a 403 for a key without me:read', async () => {
    const transport = reply({ status: 403, headers: { 'X-Api-Key-Scopes': 'files:read' }, json: { is_admin: true } });
    expect(await readCaller(transport)).toEqual({ scopes: ['files:read'] });
  });

  it("is 'all' with no header, and reports is_admin for a stored login", async () => {
    expect(await readCaller(reply({ status: 200, headers: {}, json: { is_admin: true } }))).toEqual({
      scopes: 'all',
      isAdmin: true,
    });
    expect(await readCaller(reply({ status: 200, headers: {}, json: { is_admin: false } }))).toEqual({
      scopes: 'all',
      isAdmin: false,
    });
  });

  it('leaves isAdmin unknown when an older server omits it', async () => {
    expect(await readCaller(reply({ status: 200, headers: {}, json: {} }))).toEqual({ scopes: 'all' });
  });

  it('reads an empty header as no scopes', async () => {
    expect(await readCaller(reply({ status: 200, headers: { 'x-api-key-scopes': '' } }))).toEqual({ scopes: [] });
  });

  it('throws when the request fails', async () => {
    const transport = mockTransport(async () => {
      throw new Error('ECONNREFUSED');
    });
    await expect(readCaller(transport)).rejects.toThrow('ECONNREFUSED');
  });
});
