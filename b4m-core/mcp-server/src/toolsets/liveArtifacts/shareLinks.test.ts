import { describe, expect, it } from 'vitest';
import {
  connect,
  CONFIRMATION_ID,
  fakeDeployment,
  needsConfirmation,
  PUBLIC_ID,
  textOf,
} from './__tests__/fakeDeployment';

const LINK = '65d000000000000000000004';
const manage = async (dep: ReturnType<typeof fakeDeployment>, args: Record<string, unknown>) =>
  (await connect(dep.ctx)).callTool({
    name: 'manage_live_artifact_share_link',
    arguments: { page: PUBLIC_ID, ...args },
  });

describe('manage_live_artifact_share_link', () => {
  it('answers a tool error when the list comes back in an unexpected shape', async () => {
    const dep = fakeDeployment({ 'index.html': 'a' });
    dep.overrides.listPublishedPageShareLinks = () => ({
      status: 200,
      headers: {},
      json: { data: [{ id: LINK, token: 'SECRET-TOKEN' }], next_cursor: null },
    });
    const res = await manage(dep, { action: 'list' });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(/unexpected shape/);
    expect(JSON.stringify(res)).not.toContain('SECRET-TOKEN');
  });

  it('passes the reason a last-link revoke is refused through, without a retry hint', async () => {
    const dep = fakeDeployment({ 'index.html': 'a' });
    dep.overrides.revokePublishedPageShareLink = () => ({
      status: 409,
      headers: {},
      json: { error: 'The last share link of a gated, non-public page cannot be revoked' },
    });
    const res = await manage(dep, { action: 'revoke', link_id: LINK });
    expect(textOf(res)).toMatch(/cannot be revoked/);
    expect(textOf(res)).not.toMatch(/Read the page again/);
  });

  it('lists links with their hint only, never a token or URL, and paginates', async () => {
    const dep = fakeDeployment({ 'index.html': 'a' });
    dep.overrides.listPublishedPageShareLinks = () => ({
      status: 200,
      headers: {},
      json: {
        data: [
          {
            id: LINK,
            token_hint: 'a1b2',
            token: 'SECRET-TOKEN',
            share_url: 'https://app.example.com/a/SECRET-TOKEN',
            created_at: null,
            expires_at: null,
            view_count: 3,
            last_viewed_at: null,
          },
        ],
        next_cursor: 'c2',
      },
    });
    const res = await manage(dep, { action: 'list', cursor: 'c1' });
    expect(dep.call).toHaveBeenCalledWith('listPublishedPageShareLinks', {
      params: { public_id: PUBLIC_ID },
      query: { limit: 20, cursor: 'c1' },
    });
    expect(JSON.stringify(res)).not.toContain('SECRET-TOKEN');
    expect(res.structuredContent).toMatchObject({
      result: { links: [{ id: LINK, token_hint: 'a1b2' }], next_cursor: 'c2' },
    });
  });

  it('creates a link and returns its URL once', async () => {
    const dep = fakeDeployment({ 'index.html': 'a' });
    dep.overrides.createPublishedPageShareLink = () => ({
      status: 201,
      headers: {},
      json: { id: LINK, share_url: 'https://app.example.com/a/tok', expires_at: null },
    });
    const res = await manage(dep, { action: 'create', expires_at: '2027-01-01T00:00:00Z' });
    expect(dep.call).toHaveBeenCalledWith('createPublishedPageShareLink', {
      params: { public_id: PUBLIC_ID },
      body: { expires_at: '2027-01-01T00:00:00Z' },
    });
    expect(res.structuredContent).toMatchObject({ result: { id: LINK, share_url: 'https://app.example.com/a/tok' } });
  });

  it('(AC) returns the confirmation job when a link is above the ceiling', async () => {
    const dep = fakeDeployment({ 'index.html': 'a' });
    dep.overrides.createPublishedPageShareLink = () => needsConfirmation();
    const res = await manage(dep, { action: 'create' });
    expect(res.structuredContent).toMatchObject({
      status: 'needs_confirmation',
      job: `confirmation:${CONFIRMATION_ID}`,
    });
  });

  it('revokes by a validated link_id', async () => {
    const dep = fakeDeployment({ 'index.html': 'a' });
    dep.overrides.revokePublishedPageShareLink = () => ({ status: 204, headers: {} });
    const res = await manage(dep, { action: 'revoke', link_id: LINK });
    expect(dep.call).toHaveBeenCalledWith('revokePublishedPageShareLink', {
      params: { public_id: PUBLIC_ID, link_id: LINK },
    });
    expect(res.structuredContent).toMatchObject({ result: { id: LINK, revoked: true } });
    const bad = await manage(dep, { action: 'revoke', link_id: '../x' });
    expect(bad.isError).toBe(true);
    expect(textOf(await manage(dep, { action: 'revoke' }))).toMatch(/needs link_id/);
  });

  it('reports the last link of a gated page as not revocable (409)', async () => {
    const dep = fakeDeployment({ 'index.html': 'a' });
    dep.overrides.revokePublishedPageShareLink = () => ({
      status: 409,
      headers: {},
      json: { error: 'Revoking the last link would leave the gated page unreachable' },
    });
    expect(textOf(await manage(dep, { action: 'revoke', link_id: LINK }))).toMatch(/unreachable/);
  });

  it('answers a stale cursor with the cursor hint', async () => {
    const dep = fakeDeployment({ 'index.html': 'a' });
    dep.overrides.listPublishedPageShareLinks = () => ({ status: 422, headers: {}, json: { error: 'bad cursor' } });
    expect(textOf(await manage(dep, { action: 'list', cursor: 'zzz' }))).toMatch(/next_cursor/);
  });
});
