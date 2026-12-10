import { describe, expect, it } from 'vitest';
import { MCP_API_KEY_SCOPES } from '../types/entities/UserApiKeyTypes';
import {
  MCP_CONNECTOR_FORBIDDEN_SCOPES,
  MCP_CONNECTOR_REQUESTABLE_SCOPES,
  MCP_CONNECTOR_TOKEN_PREFIX,
  isMcpConnectorRequestableScope,
} from './mcpConnector';

describe('MCP connector scopes', () => {
  it('keeps the forbidden scopes out of the requestable allowlist', () => {
    expect(MCP_CONNECTOR_REQUESTABLE_SCOPES.filter(s => MCP_CONNECTOR_FORBIDDEN_SCOPES.includes(s))).toEqual([]);
    for (const scope of MCP_CONNECTOR_FORBIDDEN_SCOPES) expect(isMcpConnectorRequestableScope(scope)).toBe(false);
  });

  it('covers the MCP key preset', () => {
    for (const scope of MCP_API_KEY_SCOPES) expect(isMcpConnectorRequestableScope(scope)).toBe(true);
  });

  it('uses a token prefix the API-key matcher (b4m_) does not match', () => {
    expect(MCP_CONNECTOR_TOKEN_PREFIX.startsWith('b4m_')).toBe(false);
  });
});
