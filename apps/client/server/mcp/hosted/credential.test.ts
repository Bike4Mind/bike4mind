import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ApiKeyScope, CreditHolderType } from '@bike4mind/common';
import {
  chainRefusalMessage,
  CREDENTIAL_MESSAGES,
  isKeylessMethod,
  isKeylessRequest,
  KEYLESS_INITIALIZE_REFUSED_CLIENTS,
  refusesKeylessInitialize,
  screenCredential,
  screenKey,
} from './credential';

const rpc = (method: string, extra: Record<string, unknown> = { id: 1 }) => ({ jsonrpc: '2.0', method, ...extra });
const initialize = (name: string) => rpc('initialize', { id: 1, params: { clientInfo: { name, version: '0' } } });
const refused = KEYLESS_INITIALIZE_REFUSED_CLIENTS as Set<string>;

let shipped: string[];
beforeEach(() => {
  shipped = [...refused];
});
afterEach(() => {
  refused.clear();
  shipped.forEach(n => refused.add(n));
});

describe('isKeylessMethod', () => {
  it.each(['initialize', 'ping', 'tools/list', 'prompts/list', 'resources/list', 'tools/call'])('takes %s', method => {
    expect(isKeylessMethod(rpc(method))).toBe(true);
  });

  it('takes an id-less notification', () => {
    expect(isKeylessMethod(rpc('notifications/initialized', {}))).toBe(true);
    expect(isKeylessMethod(rpc('notifications/cancelled', { params: { requestId: 1 } }))).toBe(true);
  });

  it.each([
    ['resources/read', rpc('resources/read')],
    ['prompts/get', rpc('prompts/get')],
    ['a notification carrying an id', rpc('notifications/initialized')],
    ['a batch', [rpc('tools/list')]],
    ['no body', undefined],
    ['a non-string method', { jsonrpc: '2.0', id: 1, method: 7 }],
  ])('refuses %s', (_label, body) => {
    expect(isKeylessMethod(body)).toBe(false);
  });
});

describe('isKeylessRequest', () => {
  const body = rpc('tools/list');

  it('is true with no credential', () => {
    expect(isKeylessRequest({ headers: {}, body })).toBe(true);
    expect(isKeylessRequest({ headers: { authorization: '' }, body })).toBe(true);
  });

  it.each([
    ['a Bearer key', { headers: { authorization: 'Bearer b4m_x' } }],
    ['a malformed Authorization header', { headers: { authorization: 'Basic abc' } }],
    ['an x-api-key header', { headers: { 'x-api-key': 'b4m_x' } }],
    ['an empty x-api-key header', { headers: { 'x-api-key': '' } }],
    ['a key in the URL', { headers: {}, query: { token: 'b4m_x' } }],
  ])('is false with %s, so the credential is screened', (_label, req) => {
    expect(isKeylessRequest({ ...req, body })).toBe(false);
  });

  it('is false for a method outside the keyless set', () => {
    expect(isKeylessRequest({ headers: {}, body: rpc('resources/read') })).toBe(false);
  });

  it('is false for a keyless initialize from a refused client', () => {
    refused.add('legacy-client');
    expect(isKeylessRequest({ headers: {}, body: initialize('Legacy-Client') })).toBe(false);
    expect(isKeylessRequest({ headers: {}, body: initialize('claude-code') })).toBe(true);
  });
});

describe('refusesKeylessInitialize', () => {
  it('matches clientInfo.name case-insensitively, on initialize only', () => {
    refused.add('legacy-client');
    expect(refusesKeylessInitialize(initialize(' LEGACY-client '))).toBe(true);
    expect(refusesKeylessInitialize(initialize('other'))).toBe(false);
    expect(
      refusesKeylessInitialize(rpc('tools/list', { id: 1, params: { clientInfo: { name: 'legacy-client' } } }))
    ).toBe(false);
  });

  it('matches the 2026-07-28 server/discover client name in _meta', () => {
    refused.add('legacy-client');
    const discover = (name: string) =>
      rpc('server/discover', {
        id: 1,
        params: { _meta: { 'io.modelcontextprotocol/clientInfo': { name, version: '0' } } },
      });
    expect(refusesKeylessInitialize(discover('Legacy-Client'))).toBe(true);
    expect(refusesKeylessInitialize(discover('other'))).toBe(false);
    expect(isKeylessRequest({ headers: {}, body: discover('legacy-client') })).toBe(false);
    expect(isKeylessRequest({ headers: {}, body: discover('claude-code') })).toBe(true);
  });

  it('refuses no client by default', () => {
    expect(refusesKeylessInitialize(initialize('claude-code'))).toBe(false);
  });
});

describe('keyless tool-call guidance', () => {
  it('gives the install line for the origin', () => {
    const text = CREDENTIAL_MESSAGES.keylessToolCall('https://app.example.com');
    expect(text).toContain(
      "claude mcp add --transport http bike4mind https://app.example.com/mcp --scope user --header 'Authorization: Bearer ${B4M_API_KEY}'"
    );
  });
});

describe('screenKey', () => {
  const email = { scopes: [ApiKeyScope.EMAIL_CAMPAIGNS_WRITE] };

  it('takes a personal MCP key and a personal key confined to the email campaign scope', () => {
    expect(screenKey({ explicitScopeOnly: true, scopes: [ApiKeyScope.ME_READ] })).toBeNull();
    expect(screenKey(email)).toBeNull();
    expect(screenKey({ ...email, billingOwnerType: CreditHolderType.User })).toBeNull();
  });

  it.each([
    ['no key', undefined],
    ['an ordinary key', { scopes: [ApiKeyScope.ME_READ] }],
    ['a key with no scopes', { scopes: [] }],
    ['another confined scope', { scopes: [ApiKeyScope.QA_INGEST] }],
    ['the email scope beside another', { scopes: [ApiKeyScope.EMAIL_CAMPAIGNS_WRITE, ApiKeyScope.ME_READ] }],
    ['an org-billed email key', { ...email, billingOwnerType: CreditHolderType.Organization }],
    ['an org-owned email key', { ...email, organizationId: 'org-1' }],
    ['an exchange email key', { ...email, oauthExchangeClientId: 'client-1' }],
  ])('refuses %s', (_label, info) => {
    expect(screenKey(info)).toBe(CREDENTIAL_MESSAGES.notMcpKey);
  });
});

describe('connector access tokens', () => {
  const screen = (authorization: string) => screenCredential({ headers: { authorization } });

  it('passes a Bearer connector token to the auth chain, as it does an MCP key', () => {
    expect(screen('Bearer b4mc_fam-1.sec_ret')).toBeNull();
    expect(screen('Bearer b4m_live_abc')).toBeNull();
  });

  it.each(['Bearer b4mc_', 'Bearer b4mc_fam1', 'Bearer b4mc_a.b.c', 'ApiKey b4mc_a.b'])('refuses %s', header => {
    expect(screen(header)).toBe(CREDENTIAL_MESSAGES.notMcpKey);
  });

  it('words a refused connector token as a sign-in to redo, not a key to fix', () => {
    expect(chainRefusalMessage('connector_token:revoked')).toBe(CREDENTIAL_MESSAGES.connectorToken);
    expect(chainRefusalMessage('connector_token:expired')).toBe(CREDENTIAL_MESSAGES.connectorToken);
    expect(chainRefusalMessage('expired')).toBe(CREDENTIAL_MESSAGES.expired);
  });
});
