import { describe, expect, it } from 'vitest';
import {
  connect,
  CONFIRMATION_ID,
  fakeDeployment,
  needsConfirmation,
  PUBLIC_ID,
  textOf,
} from './__tests__/fakeDeployment';

const COMMENT = '65c000000000000000000001';
const REPLY = '65c000000000000000000009';
const reply = async (dep: ReturnType<typeof fakeDeployment>, args: Record<string, unknown>) =>
  (await connect(dep.ctx)).callTool({
    name: 'reply_to_live_artifact_comment',
    arguments: { page: PUBLIC_ID, comment_id: COMMENT, ...args },
  });
const deployment = () => {
  const dep = fakeDeployment({ 'index.html': 'a' });
  dep.overrides.createPublishedPageComment = () => ({ status: 201, headers: {}, json: { id: REPLY } });
  dep.overrides.updatePublishedPageComment = () => ({ status: 200, headers: {}, json: { id: COMMENT } });
  return dep;
};
const ops = (dep: ReturnType<typeof fakeDeployment>) => dep.call.mock.calls.map(([op]) => op);

describe('reply_to_live_artifact_comment', () => {
  it('replies in the thread of comment_id, then resolves', async () => {
    const dep = deployment();
    const res = await reply(dep, { reply: 'Fixed in the new version.', resolve: true });
    expect(dep.call).toHaveBeenCalledWith('createPublishedPageComment', {
      params: { public_id: PUBLIC_ID },
      body: { body: 'Fixed in the new version.', thread_root_id: COMMENT },
    });
    expect(dep.call).toHaveBeenCalledWith('updatePublishedPageComment', {
      params: { public_id: PUBLIC_ID, comment_id: COMMENT },
      body: { resolved: true },
    });
    expect(ops(dep)).toEqual(['createPublishedPageComment', 'updatePublishedPageComment']);
    expect(res.structuredContent).toEqual({
      status: 'done',
      result: { public_id: PUBLIC_ID, comment_id: COMMENT, reply_id: REPLY, resolved: true },
    });
  });

  it('resolve false reopens without posting anything', async () => {
    const dep = deployment();
    const res = await reply(dep, { resolve: false });
    expect(ops(dep)).toEqual(['updatePublishedPageComment']);
    expect(dep.call).toHaveBeenCalledWith(
      'updatePublishedPageComment',
      expect.objectContaining({ body: { resolved: false } })
    );
    expect(res.structuredContent).toMatchObject({ result: { resolved: false } });
  });

  it('(AC) returns the confirmation job when a reply needs approval, and does not resolve', async () => {
    const dep = deployment();
    dep.overrides.createPublishedPageComment = () => needsConfirmation();
    const res = await reply(dep, { reply: 'Thanks', resolve: true });
    expect(res.structuredContent).toMatchObject({
      status: 'needs_confirmation',
      job: `confirmation:${CONFIRMATION_ID}`,
      confirm_url: 'https://app.example.com/mcp/confirm/x',
      note: expect.stringMatching(/resolve was not sent/),
    });
    expect(ops(dep)).not.toContain('updatePublishedPageComment');
  });

  it('returns the confirmation job when resolving needs approval, naming the reply that landed', async () => {
    const dep = deployment();
    dep.overrides.updatePublishedPageComment = () => needsConfirmation();
    const res = await reply(dep, { reply: 'Thanks', resolve: true });
    expect(res.structuredContent).toMatchObject({
      status: 'needs_confirmation',
      job: `confirmation:${CONFIRMATION_ID}`,
      note: expect.stringContaining(REPLY),
    });
    const resolveOnly = deployment();
    resolveOnly.overrides.updatePublishedPageComment = () => needsConfirmation();
    expect((await reply(resolveOnly, { resolve: true })).structuredContent).toMatchObject({
      status: 'needs_confirmation',
    });
  });

  it('refuses an empty call or a bad comment_id before any call', async () => {
    const dep = deployment();
    expect(textOf(await reply(dep, {}))).toMatch(/Pass reply, resolve, or both/);
    expect((await reply(dep, { comment_id: '../x', resolve: true })).isError).toBe(true);
    expect((await reply(dep, { reply: '', resolve: true })).isError).toBe(true);
    expect(dep.call).not.toHaveBeenCalled();
  });

  it('gives the fix for comments_disabled, invalid_thread_root and comment_rate_limited', async () => {
    const cases = [
      ['comments_disabled', 422, /update_live_artifact comment_policy/],
      ['invalid_thread_root', 422, /List the comments again/],
      ['comment_rate_limited', 429, /Wait a minute/],
    ] as const;
    for (const [errorCode, status, fix] of cases) {
      const dep = deployment();
      dep.overrides.createPublishedPageComment = () => ({ status, headers: {}, json: { error: 'no', errorCode } });
      const res = await reply(dep, { reply: 'x' });
      expect(res.isError).toBe(true);
      expect(textOf(res)).toMatch(fix);
    }
  });

  it('states that it writes to the open world', async () => {
    const tool = (await (await connect(deployment().ctx)).listTools()).tools.find(
      t => t.name === 'reply_to_live_artifact_comment'
    )!;
    expect(tool.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    });
    expect(tool.description).toMatch(/visible to everyone who can see the page/);
  });
});
