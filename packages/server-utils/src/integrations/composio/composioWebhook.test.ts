// @vitest-environment node
import { createHmac } from 'crypto';
import { describe, expect, it } from 'vitest';
import { parseComposioEvent, verifyComposioWebhook } from './composioWebhook';

const SECRET = 'test-webhook-secret';
const NOW = 1_800_000_000_000;
const TS = String(NOW / 1000);
const BODY = JSON.stringify({
  id: 'evt_1',
  type: 'composio.connected_account.activated',
  data: { id: 'ca_1', status: 'ACTIVE', toolkit: { slug: 'gmail' } },
});

const sign = (id: string, ts: string, body: string, key: string | Buffer = SECRET) =>
  `v1,${createHmac('sha256', key).update(`${id}.${ts}.${body}`).digest('base64')}`;

const input = (overrides: Partial<Parameters<typeof verifyComposioWebhook>[0]> = {}) => ({
  id: 'msg_1',
  timestamp: TS,
  signature: sign('msg_1', TS, BODY),
  rawBody: BODY,
  secret: SECRET,
  now: NOW,
  ...overrides,
});

describe('verifyComposioWebhook', () => {
  it('accepts a valid signature', () => {
    expect(verifyComposioWebhook(input())).toBe(true);
  });

  it('accepts a valid signature among several', () => {
    expect(verifyComposioWebhook(input({ signature: `v1,AAAA ${sign('msg_1', TS, BODY)}` }))).toBe(true);
  });

  it('accepts a whsec_ secret used as a base64 key', () => {
    const key = Buffer.from('raw-key-bytes');
    const secret = `whsec_${key.toString('base64')}`;
    expect(verifyComposioWebhook(input({ secret, signature: sign('msg_1', TS, BODY, key) }))).toBe(true);
  });

  it('rejects a bad signature', () => {
    expect(verifyComposioWebhook(input({ signature: sign('msg_1', TS, BODY, 'other-secret') }))).toBe(false);
  });

  it('rejects a body that changed after signing', () => {
    expect(verifyComposioWebhook(input({ rawBody: `${BODY} ` }))).toBe(false);
  });

  it('rejects a signature without the v1 prefix', () => {
    expect(verifyComposioWebhook(input({ signature: sign('msg_1', TS, BODY).slice(3) }))).toBe(false);
  });

  it('rejects a stale or future timestamp', () => {
    const stale = String(NOW / 1000 - 301);
    expect(verifyComposioWebhook(input({ timestamp: stale, signature: sign('msg_1', stale, BODY) }))).toBe(false);
    const future = String(NOW / 1000 + 301);
    expect(verifyComposioWebhook(input({ timestamp: future, signature: sign('msg_1', future, BODY) }))).toBe(false);
  });

  it('rejects missing headers or secret', () => {
    expect(verifyComposioWebhook(input({ id: undefined }))).toBe(false);
    expect(verifyComposioWebhook(input({ timestamp: undefined }))).toBe(false);
    expect(verifyComposioWebhook(input({ signature: undefined }))).toBe(false);
    expect(verifyComposioWebhook(input({ secret: '' }))).toBe(false);
  });
});

describe('parseComposioEvent', () => {
  it('reads the type, account id, toolkit and status', () => {
    expect(parseComposioEvent(BODY)).toEqual({
      type: 'composio.connected_account.activated',
      connectedAccountId: 'ca_1',
      toolkit: 'gmail',
      status: 'ACTIVE',
    });
  });

  it('returns null for a body that is not a typed JSON object', () => {
    expect(parseComposioEvent('not json')).toBeNull();
    expect(parseComposioEvent('[]')).toBeNull();
    expect(parseComposioEvent('{"data":{}}')).toBeNull();
  });
});
