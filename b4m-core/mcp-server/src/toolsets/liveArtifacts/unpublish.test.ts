import { describe, expect, it } from 'vitest';
import { parseJob } from '../../jobs/registry';
import { connect, CONFIRMATION_ID, fakeDeployment, PUBLIC_ID, textOf } from './__tests__/fakeDeployment';

const unpublish = async (dep: ReturnType<typeof fakeDeployment>, page = PUBLIC_ID) =>
  (await connect(dep.ctx)).callTool({ name: 'unpublish_live_artifact', arguments: { page } });

describe('unpublish_live_artifact', () => {
  it('(AC) always comes back as a confirmation job that wait_for_job accepts', async () => {
    const dep = fakeDeployment({ 'index.html': 'a' });
    const res = await unpublish(dep);
    expect(res.structuredContent).toMatchObject({
      status: 'needs_confirmation',
      job: `confirmation:${CONFIRMATION_ID}`,
      confirm_url: 'https://app.example.com/mcp/confirm/x',
    });
    expect(typeof parseJob(String(res.structuredContent!.job))).toBe('object');
    expect(dep.page()).not.toBeNull();
  });

  it('reports a 204 as done', async () => {
    const dep = fakeDeployment({ 'index.html': 'a' });
    dep.overrides.deletePublishedPage = () => ({ status: 204, headers: {} });
    expect((await unpublish(dep)).structuredContent).toMatchObject({
      status: 'done',
      result: { public_id: PUBLIC_ID, unpublished: true },
    });
  });

  it('maps 404 and refuses a bad page id before any call', async () => {
    const dep = fakeDeployment({ 'index.html': 'a' });
    dep.overrides.deletePublishedPage = () => ({ status: 404, headers: {}, json: { error: 'not found' } });
    expect(textOf(await unpublish(dep))).toMatch(/no such page of yours/);
    dep.call.mockClear();
    expect((await unpublish(dep, 'a b')).isError).toBe(true);
    expect(dep.call).not.toHaveBeenCalled();
  });
});
