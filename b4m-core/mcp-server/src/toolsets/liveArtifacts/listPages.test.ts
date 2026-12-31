import { describe, expect, it } from 'vitest';
import { connect, fakeDeployment, PUBLIC_ID, textOf } from './__tests__/fakeDeployment';

const list = async (dep: ReturnType<typeof fakeDeployment>, args: Record<string, unknown> = {}) =>
  (await connect(dep.ctx)).callTool({ name: 'list_live_artifacts', arguments: args });

const ROW = {
  public_id: PUBLIC_ID,
  url: 'https://app.example.com/p/u/u1/report',
  title: 'Report',
  visibility: 'organization',
  access_gate: { kind: 'passphrase' },
  comment_policy: 'open',
  file_count: 2,
  size_bytes: 30,
  published_at: '2026-12-01T00:00:00.000Z',
  updated_at: '2026-12-02T00:00:00.000Z',
  tier: 'user',
  scope_id: 'u1',
};

describe('list_live_artifacts', () => {
  it('forwards q, visibility, limit and cursor, and returns page summaries with the next cursor', async () => {
    const dep = fakeDeployment();
    dep.overrides.listPublishedPages = () => ({ status: 200, headers: {}, json: { data: [ROW], next_cursor: 'c2' } });
    const res = await list(dep, { q: 'report', visibility: 'organization', limit: 5, cursor: 'c1' });
    expect(dep.call).toHaveBeenCalledWith('listPublishedPages', {
      query: { q: 'report', visibility: 'organization', limit: 5, cursor: 'c1' },
    });
    expect(res.structuredContent).toEqual({
      status: 'done',
      result: {
        pages: [
          {
            public_id: PUBLIC_ID,
            url: ROW.url,
            title: 'Report',
            visibility: 'organization',
            access_gate_kind: 'passphrase',
            comment_policy: 'open',
            file_count: 2,
            size_bytes: 30,
            published_at: ROW.published_at,
            updated_at: ROW.updated_at,
          },
        ],
        next_cursor: 'c2',
      },
    });
    expect(dep.writes).toEqual([]);
  });

  it('answers a stale cursor with the cursor hint, and maps 403 and 429', async () => {
    const dep = fakeDeployment();
    dep.overrides.listPublishedPages = () => ({ status: 422, headers: {}, json: { error: 'bad cursor' } });
    expect(textOf(await list(dep, { cursor: 'zzz' }))).toMatch(/next_cursor/);
    dep.overrides.listPublishedPages = () => ({
      status: 403,
      headers: {},
      json: { error: 'Missing scope', required_scopes: ['artifacts:publish'] },
    });
    expect(textOf(await list(dep))).toMatch(/needs: artifacts:publish/);
    dep.overrides.listPublishedPages = () => ({ status: 429, headers: { 'retry-after': '7' }, json: {} });
    expect(textOf(await list(dep))).toMatch(/Rate limited\. Wait a minute/);
  });

  it('refuses an unknown visibility before any call', async () => {
    const dep = fakeDeployment();
    expect((await list(dep, { visibility: 'everyone' })).isError).toBe(true);
    expect(dep.call).not.toHaveBeenCalled();
  });
});
