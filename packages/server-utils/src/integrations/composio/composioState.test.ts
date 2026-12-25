// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { COMPOSIO_STATE_MAX_AGE_MS, signComposioState, verifyComposioState } from './composioState';

const SECRET = 'jwt-secret';
const NOW = 1_800_000_000_000;
const payload = { userId: 'user-1', integration: 'gmail', ts: NOW, nh: 'nonce-hash' };

describe('composio connect state', () => {
  it('round-trips a signed state from the same browser', () => {
    expect(verifyComposioState(signComposioState(payload, SECRET), SECRET, 'nonce-hash', NOW)).toEqual(payload);
  });

  it('rejects a state signed with another secret', () => {
    expect(verifyComposioState(signComposioState(payload, 'other'), SECRET, 'nonce-hash', NOW)).toBeNull();
  });

  it('rejects a state whose payload was swapped for another user', () => {
    const [, signature] = signComposioState(payload, SECRET).split('.');
    const forged = Buffer.from(JSON.stringify({ ...payload, userId: 'user-2' })).toString('base64url');
    expect(verifyComposioState(`${forged}.${signature}`, SECRET, 'nonce-hash', NOW)).toBeNull();
  });

  it('rejects a state completed in another browser or with no nonce cookie', () => {
    const state = signComposioState(payload, SECRET);
    expect(verifyComposioState(state, SECRET, 'other-hash', NOW)).toBeNull();
    expect(verifyComposioState(state, SECRET, null, NOW)).toBeNull();
  });

  it('rejects an expired state', () => {
    const state = signComposioState(payload, SECRET);
    expect(verifyComposioState(state, SECRET, 'nonce-hash', NOW + COMPOSIO_STATE_MAX_AGE_MS + 1)).toBeNull();
  });

  it('rejects junk', () => {
    expect(verifyComposioState(undefined, SECRET, 'nonce-hash', NOW)).toBeNull();
    expect(verifyComposioState('a.b.c', SECRET, 'nonce-hash', NOW)).toBeNull();
    expect(verifyComposioState('abc', SECRET, 'nonce-hash', NOW)).toBeNull();
  });
});
