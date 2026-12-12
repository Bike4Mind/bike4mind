// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { parseOAuthAuthorizeSearch } from './authorizeSearch';

describe('parseOAuthAuthorizeSearch', () => {
  it('keeps the RFC 8707 resource an MCP connector sends', () => {
    const search = parseOAuthAuthorizeSearch({
      client_id: 'https://claude.example/oauth/client.json',
      redirect_uri: 'https://claude.example/callback',
      response_type: 'code',
      code_challenge: 'abc',
      code_challenge_method: 'S256',
      resource: 'https://app.example/mcp',
    });
    expect(search).toMatchObject({
      client_id: 'https://claude.example/oauth/client.json',
      resource: 'https://app.example/mcp',
      code_challenge: 'abc',
    });
  });

  it('drops parameters it does not declare and empty values', () => {
    const search = parseOAuthAuthorizeSearch({ client_id: 'c', unknown: 'x', scope: '' });
    expect(search).not.toHaveProperty('unknown');
    expect(search.scope).toBeUndefined();
  });
});
