import { describe, it, expect, vi } from 'vitest';
import { z } from 'zod';
import { B4mApiError } from '@bike4mind/sdk';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { B4mApiClient } from './b4mApiClient';
import { registerTools } from './tools';

const mockClient = (overrides: Record<string, unknown>): B4mApiClient =>
  ({ baseURL: 'http://localhost:3000', ...overrides }) as unknown as B4mApiClient;

const collect = (client: B4mApiClient) => {
  const handlers = new Map<string, (args: unknown) => Promise<CallToolResult>>();
  const schemas = new Map<string, z.ZodRawShape>();
  const annotations = new Map<string, Record<string, unknown>>();
  const server = {
    registerTool: (
      name: string,
      config: { inputSchema: z.ZodRawShape; annotations?: Record<string, unknown> },
      cb: (args: unknown) => Promise<CallToolResult>
    ) => {
      handlers.set(name, cb);
      schemas.set(name, config.inputSchema);
      annotations.set(name, config.annotations ?? {});
    },
  } as unknown as McpServer;
  registerTools(server, client);
  const parse = (name: string, args: unknown) => z.object(schemas.get(name)!).safeParse(args);
  const call = async (name: string, args: unknown) => handlers.get(name)!(args);
  return { annotations, parse, call };
};

const text = (result: CallToolResult) => (result.content[0] as { text: string }).text;
const out = (result: CallToolResult) => result.structuredContent as Record<string, unknown>;

describe('lake follow tools', () => {
  it('discover_lakes passes search, limit and cursor and returns the next cursor', async () => {
    const listPublicDataLakes = vi.fn().mockResolvedValue({ data: [{ id: 'l1', name: 'Lake' }], nextCursor: 'n' });
    const result = await collect(mockClient({ listPublicDataLakes })).call('discover_lakes', {
      search: 'coast',
      limit: 10,
      cursor: 'c0',
    });
    expect(listPublicDataLakes).toHaveBeenCalledWith({ search: 'coast', limit: 10, cursor: 'c0' });
    expect(out(result)).toEqual({ lakes: [{ id: 'l1', name: 'Lake' }], nextCursor: 'n' });
  });

  it('discover_lakes caps limit at 50, the endpoint maximum', () => {
    const { parse } = collect(mockClient({}));
    expect(parse('discover_lakes', { limit: 50 }).success).toBe(true);
    expect(parse('discover_lakes', { limit: 51 }).success).toBe(false);
  });

  it('follow_lake and unfollow_lake pass the lake id through', async () => {
    const followLake = vi.fn().mockResolvedValue({ lake_id: 'l1', followed: true });
    const unfollowLake = vi.fn().mockResolvedValue({ lake_id: 'l1', followed: false });
    const tools = collect(mockClient({ followLake, unfollowLake }));
    expect(out(await tools.call('follow_lake', { lake_id: 'l1' }))).toEqual({ lake_id: 'l1', followed: true });
    expect(out(await tools.call('unfollow_lake', { lake_id: 'l1' }))).toEqual({ lake_id: 'l1', followed: false });
    expect(followLake).toHaveBeenCalledWith('l1');
    expect(unfollowLake).toHaveBeenCalledWith('l1');
  });

  it('marks discover_lakes read-only and the follow pair as idempotent writes', () => {
    const { annotations } = collect(mockClient({}));
    expect(annotations.get('discover_lakes')).toMatchObject({ readOnlyHint: true });
    expect(annotations.get('follow_lake')).toMatchObject({ readOnlyHint: false, idempotentHint: true });
    expect(annotations.get('unfollow_lake')).toMatchObject({ readOnlyHint: false, idempotentHint: true });
  });

  it('surfaces a not-found follow as a tool error', async () => {
    const followLake = vi.fn().mockRejectedValue(new B4mApiError(404, { error: 'Data lake not found' }, new Headers()));
    const result = await collect(mockClient({ followLake })).call('follow_lake', { lake_id: 'private' });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('Data lake not found');
  });

  it.each([
    ['discover_lakes', 'listPublicDataLakes', {}, 'datalake:read'],
    ['follow_lake', 'followLake', { lake_id: 'l1' }, 'datalake:write'],
    ['unfollow_lake', 'unfollowLake', { lake_id: 'l1' }, 'datalake:write'],
  ] as const)('%s maps a 403 to an error naming the scope', async (tool, method, args, scope) => {
    const forbidden = new B4mApiError(403, { error: 'forbidden', required_scopes: [scope] }, new Headers());
    const result = await collect(mockClient({ [method]: vi.fn().mockRejectedValue(forbidden) })).call(tool, args);
    expect(result.isError).toBe(true);
    expect(text(result)).toContain(`recommended scope: ${scope}`);
  });
});

describe('list_lakes access labels', () => {
  it('carries accessReason, and isFollowed only when the API sends it', async () => {
    const listDataLakes = vi.fn().mockResolvedValue({
      data: [
        { id: 'a', name: 'A', slug: 'a', access_reason: 'followed', is_followed: true },
        { id: 'b', name: 'B', slug: 'b', access_reason: 'owner' },
      ],
      nextCursor: null,
    });
    const lakes = out(await collect(mockClient({ listDataLakes })).call('list_lakes', { limit: 25 })).lakes as Record<
      string,
      unknown
    >[];
    expect(lakes[0]).toMatchObject({ accessReason: 'followed', isFollowed: true });
    expect(lakes[1]).toMatchObject({ accessReason: 'owner' });
    expect(lakes[1]).not.toHaveProperty('isFollowed');
  });

  it('passes public_lakes through to the API client, and leaves it unset by default', async () => {
    const listDataLakes = vi.fn().mockResolvedValue({ data: [], nextCursor: null });
    const tools = collect(mockClient({ listDataLakes }));
    await tools.call('list_lakes', { limit: 25, public_lakes: 'followed' });
    expect(listDataLakes).toHaveBeenLastCalledWith(expect.objectContaining({ public_lakes: 'followed' }));
    await tools.call('list_lakes', { limit: 25 });
    expect(listDataLakes.mock.calls[listDataLakes.mock.calls.length - 1]?.[0]).not.toHaveProperty('public_lakes');
  });
});
