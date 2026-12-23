import { describe, expect, it } from 'vitest';
import { MCP_API_KEY_SCOPES } from '../types/entities/UserApiKeyTypes';
import {
  MCP_CONNECTOR_FORBIDDEN_SCOPES,
  MCP_CONNECTOR_REQUESTABLE_SCOPES,
  MCP_CONNECTOR_TOKEN_PREFIX,
  classifyDcrRedirectUri,
  isMcpConnectorRequestableScope,
} from './mcpConnector';

describe('MCP connector scopes', () => {
  it('keeps the forbidden scopes out of the requestable allowlist', () => {
    expect(MCP_CONNECTOR_REQUESTABLE_SCOPES.filter(s => MCP_CONNECTOR_FORBIDDEN_SCOPES.includes(s))).toEqual([]);
    for (const scope of MCP_CONNECTOR_FORBIDDEN_SCOPES) expect(isMcpConnectorRequestableScope(scope)).toBe(false);
  });

  it('never lets a connector request the email campaign scope', () => {
    expect(MCP_CONNECTOR_FORBIDDEN_SCOPES).toContain('email-campaigns:write');
    expect(isMcpConnectorRequestableScope('email-campaigns:write')).toBe(false);
  });

  it('covers the MCP key preset, the Bob scopes included', () => {
    for (const scope of MCP_API_KEY_SCOPES) expect(isMcpConnectorRequestableScope(scope)).toBe(true);
    expect(isMcpConnectorRequestableScope('bob:read')).toBe(true);
    expect(isMcpConnectorRequestableScope('bob:run')).toBe(true);
    expect(new Set(MCP_CONNECTOR_REQUESTABLE_SCOPES).size).toBe(MCP_CONNECTOR_REQUESTABLE_SCOPES.length);
  });

  it('uses a token prefix the API-key matcher (b4m_) does not match', () => {
    expect(MCP_CONNECTOR_TOKEN_PREFIX.startsWith('b4m_')).toBe(false);
  });
});

describe('classifyDcrRedirectUri', () => {
  it.each([
    'https://chatgpt.com/connector_platform_oauth_redirect',
    'https://chatgpt.com/connector/oauth/abc_DEF-123',
    'https://vscode.dev/redirect',
    'https://insiders.vscode.dev/redirect',
    'cursor://anysphere.cursor-mcp/oauth/callback',
    'vscode://vscode.github-authentication/did-authenticate',
    'vscode-insiders://ms-vscode.mcp/callback',
    'http://localhost:6274/oauth/callback',
    'http://127.0.0.1:33418/',
    'http://[::1]:5000/cb',
  ])('verifies %s', uri => {
    expect(classifyDcrRedirectUri(uri)).toBe('verified');
  });

  it.each([
    'https://chatgpt.com.evil.test/connector_platform_oauth_redirect',
    'https://evil.test/?chatgpt.com',
    'https://evil.test/connector_platform_oauth_redirect',
    'https://chatgpt.com/connector_platform_oauth_redirect?x=1',
    'https://chatgpt.com/connector_platform_oauth_redirect/',
    'https://chatgpt.com/connector/oauth/a/b',
    'https://chatgpt.com/connector/oauth/',
    'https://chatgpt.com/connector/oauth/../../evil',
    'https://chatgpt.com:8443/connector_platform_oauth_redirect',
    'https://CHATGPT.com/connector_platform_oauth_redirect',
    'https://example.com/callback',
  ])('accepts %s as unverified', uri => {
    expect(classifyDcrRedirectUri(uri)).toBe('unverified');
  });

  it.each([
    'javascript:alert(1)',
    'data:text/html,hi',
    'file:///etc/passwd',
    'claude://callback',
    'HTTPS://chatgpt.com/connector_platform_oauth_redirect',
    'Cursor://anysphere.cursor-mcp/oauth/callback',
    'cursor://user:pw@x/cb',
    'https://user@chatgpt.com/connector_platform_oauth_redirect',
    'http://localhost.evil.test/cb',
    'http://example.com/cb',
    'https://chatgpt.com/connector_platform_oauth_redirect ',
    'https://chatgpt.com/connector_platform_oauth_redirect#x',
    'http://localhost/cb\n',
    'not a url',
    `https://example.com/${'a'.repeat(2048)}`,
  ])('refuses %s', uri => {
    expect(classifyDcrRedirectUri(uri)).toBe('invalid');
  });
});
