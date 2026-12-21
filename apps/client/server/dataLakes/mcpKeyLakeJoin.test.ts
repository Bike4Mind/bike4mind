import { describe, it, expect } from 'vitest';
import { MCP_KEY_LAKE_JOIN_REFUSED, refuseMcpKeyLakeJoin } from './mcpKeyLakeJoin';

describe('refuseMcpKeyLakeJoin', () => {
  it('refuses an MCP key or connector with a 403', () => {
    let thrown: unknown;
    try {
      refuseMcpKeyLakeJoin({ keyId: 'k', exposureCeiling: 'private' } as { exposureCeiling?: unknown });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject({ statusCode: 403, message: MCP_KEY_LAKE_JOIN_REFUSED });
  });

  it('passes a session and a plain key', () => {
    expect(() => refuseMcpKeyLakeJoin(undefined)).not.toThrow();
    expect(() => refuseMcpKeyLakeJoin({ keyId: 'k' } as { exposureCeiling?: unknown })).not.toThrow();
  });
});
