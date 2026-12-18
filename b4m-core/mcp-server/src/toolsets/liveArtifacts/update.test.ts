import { describe, expect, it } from 'vitest';
import {
  connect,
  CONFIRMATION_ID,
  fakeDeployment,
  needsConfirmation,
  PUBLIC_ID,
  textOf,
} from './__tests__/fakeDeployment';

const update = async (dep: ReturnType<typeof fakeDeployment>, args: Record<string, unknown>) =>
  (await connect(dep.ctx)).callTool({ name: 'update_live_artifact', arguments: { page: PUBLIC_ID, ...args } });

describe('update_live_artifact', () => {
  it('sends only the settings passed, null clearing the gate', async () => {
    const dep = fakeDeployment({ 'index.html': 'a' });
    const res = await update(dep, { title: 'New', access_gate: null });
    expect(dep.call).toHaveBeenCalledWith('updatePublishedPage', {
      params: { public_id: PUBLIC_ID },
      body: { title: 'New', access_gate: null },
    });
    expect(res.structuredContent).toMatchObject({ status: 'done', result: { public_id: PUBLIC_ID, restored: false } });
  });

  it('(AC) returns the confirmation job for a widening above the ceiling', async () => {
    const dep = fakeDeployment({ 'index.html': 'a' });
    dep.overrides.updatePublishedPage = () => needsConfirmation();
    const res = await update(dep, { visibility: 'public' });
    expect(res.structuredContent).toMatchObject({
      status: 'needs_confirmation',
      job: `confirmation:${CONFIRMATION_ID}`,
      confirm_url: expect.any(String),
    });
  });

  it('restores a version, or the previous one', async () => {
    const dep = fakeDeployment({ 'index.html': 'a' });
    await update(dep, { restore_version: 'a'.repeat(64) });
    await update(dep, { restore_version: 'previous' });
    const bodies = dep.call.mock.calls.filter(([op]) => op === 'restorePublishedPageVersion').map(([, r]) => r!.body);
    expect(bodies).toEqual([{ sha: 'a'.repeat(64) }, {}]);
  });

  it('refuses settings mixed with a restore, and an empty call, before any transport call', async () => {
    const dep = fakeDeployment({ 'index.html': 'a' });
    expect(textOf(await update(dep, { title: 'x', restore_version: 'previous' }))).toMatch(/not both/);
    expect(textOf(await update(dep, {}))).toMatch(/Nothing to change/);
    expect(dep.call).not.toHaveBeenCalled();
  });

  it.each([
    [403, { error: 'Forbidden', errorCode: 'public_sharing_blocked' }, /blocks public links/],
    [404, { error: 'Published page not found' }, /no such page of yours/],
    [409, { error: 'A revision is in progress' }, /revision is in progress/],
    [422, { error: 'Invalid', errorCode: 'gate_requires_enforcing_surface' }, /create a share link/],
    [429, { error: 'Slow down' }, /rate limited/],
  ])('maps HTTP %i to a fix', async (status, json, message) => {
    const dep = fakeDeployment({ 'index.html': 'a' });
    dep.overrides.updatePublishedPage = () => ({ status, headers: {}, json });
    const res = await update(dep, { visibility: 'organization' });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(message);
  });
});
