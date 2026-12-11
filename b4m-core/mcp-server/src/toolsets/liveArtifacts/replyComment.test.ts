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
const resultOf = (r: { structuredContent?: unknown }) =>
  (r.structuredContent as { result: Record<string, unknown> }).result;
const allText = (r: { content: unknown }) => (r.content as { text: string }[]).map(c => c.text).join('\n');
const ops = (dep: ReturnType<typeof fakeDeployment>) => dep.call.mock.calls.map(([op]) => op);

describe('reply_to_live_artifact_comment', () => {
  it('replies in the thread of comment_id, then resolves the comment and the new reply', async () => {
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
    expect(dep.call).toHaveBeenCalledWith('updatePublishedPageComment', {
      params: { public_id: PUBLIC_ID, comment_id: REPLY },
      body: { resolved: true },
    });
    expect(ops(dep)).toEqual([
      'createPublishedPageComment',
      'updatePublishedPageComment',
      'updatePublishedPageComment',
    ]);
    const patched = dep.call.mock.calls.slice(1).map(([, req]) => req?.params?.comment_id);
    expect(patched).toEqual([COMMENT, REPLY]);
    expect(res.structuredContent).toEqual({
      status: 'done',
      result: { public_id: PUBLIC_ID, comment_id: COMMENT, reply_id: REPLY, resolved: true, reply_resolved: true },
    });
  });

  it('leaves the reply open when it only replies or reopens', async () => {
    for (const args of [{ reply: 'Noted.' }, { reply: 'Reopening.', resolve: false }]) {
      const dep = deployment();
      const res = await reply(dep, args);
      expect(dep.call).not.toHaveBeenCalledWith(
        'updatePublishedPageComment',
        expect.objectContaining({ params: { public_id: PUBLIC_ID, comment_id: REPLY } })
      );
      expect(resultOf(res).reply_resolved).toBeUndefined();
    }
  });

  it('names what landed when resolving the reply fails', async () => {
    const dep = deployment();
    dep.overrides.updatePublishedPageComment = (req?: { params?: Record<string, string> }) =>
      req?.params?.comment_id === REPLY
        ? { status: 500, headers: {}, json: { error: 'boom' } }
        : { status: 200, headers: {}, json: { id: COMMENT } };
    const res = await reply(dep, { reply: 'Fixed.', resolve: true });
    expect(res.isError).toBe(true);
    const text = allText(res);
    expect(text).toMatch(/Resolving the reply failed/);
    expect(text).toContain(
      `The reply was posted (reply_id ${REPLY}) and the comment resolved; only the reply is still open: ` +
        `call again with resolve: true for comment_id ${REPLY}.`
    );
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
    expect((res.structuredContent as { note: string }).note).toBe(
      `resolve was not sent. If wait_for_job reports done, call again with resolve: true for comment_id ${COMMENT}, ` +
        `then again with resolve: true and comment_id set to the job's comment_id (the reply). ` +
        'If it reports cancelled, nothing was posted; leave the comment open. If it reports failed or ' +
        'outcome_unknown, check list_live_artifact_comments for the reply first, and if it is there, resolve as ' +
        'on done, otherwise leave the comment open.'
    );
    expect(ops(dep)).not.toContain('updatePublishedPageComment');
  });

  it.each([400, 403, 429])(
    'a %i reply failure with resolve true says the reply was not posted, not wait_for_job',
    async status => {
      const dep = deployment();
      dep.overrides.createPublishedPageComment = () => ({ status, headers: {}, json: { error: 'nope' } });
      const res = await reply(dep, { reply: 'Thanks', resolve: true });
      expect(res.isError).toBe(true);
      expect(allText(res)).toContain('The reply was not posted and resolve was not sent.');
      expect(allText(res)).not.toContain('wait_for_job');
      expect(ops(dep)).not.toContain('updatePublishedPageComment');
    }
  );

  it('says to reopen only after the post when a reply with resolve false needs approval', async () => {
    const dep = deployment();
    dep.overrides.createPublishedPageComment = () => needsConfirmation();
    const res = await reply(dep, { reply: 'Reopening.', resolve: false });
    expect(res.structuredContent).toMatchObject({
      status: 'needs_confirmation',
      note: 'resolve was not sent; call again with resolve: false only once the reply is posted.',
    });
    expect(ops(dep)).not.toContain('updatePublishedPageComment');
  });

  it('names the reply and the reopen still left when reopening fails after the post', async () => {
    const dep = deployment();
    dep.overrides.updatePublishedPageComment = () => ({ status: 500, headers: {}, json: { error: 'boom' } });
    const res = await reply(dep, { reply: 'Reopening.', resolve: false });
    expect(res.isError).toBe(true);
    expect(allText(res)).toContain(
      `The reply was posted (reply_id ${REPLY}); only reopening comment_id ${COMMENT} is left.`
    );
  });

  it('names the reply and both resolves still left when resolving the comment fails after the post', async () => {
    const dep = deployment();
    dep.overrides.updatePublishedPageComment = () => ({ status: 500, headers: {}, json: { error: 'boom' } });
    const res = await reply(dep, { reply: 'Fixed.', resolve: true });
    expect(res.isError).toBe(true);
    expect(allText(res)).toContain(
      `The reply was posted (reply_id ${REPLY}). Still left: call again with resolve: true for comment_id ${COMMENT}, ` +
        `then for comment_id ${REPLY} (the reply).`
    );
  });

  it('names the posted reply when a resolve PATCH throws instead of answering', async () => {
    for (const failOn of [COMMENT, REPLY]) {
      const dep = deployment();
      dep.overrides.updatePublishedPageComment = (req?: { params?: Record<string, string> }) => {
        if (req?.params?.comment_id === failOn) throw new Error('socket hang up');
        return { status: 200, headers: {}, json: { id: COMMENT } };
      };
      const res = await reply(dep, { reply: 'Fixed.', resolve: true });
      expect(res.isError).toBe(true);
      expect(allText(res)).toContain('socket hang up');
      expect(allText(res)).toContain(
        failOn === COMMENT
          ? `The reply was posted (reply_id ${REPLY}). Still left: call again with resolve: true for comment_id ${COMMENT}`
          : `The reply was posted (reply_id ${REPLY}) and the comment resolved; only the reply is still open`
      );
    }
  });

  it('returns the confirmation job when resolving needs approval, naming the reply that landed', async () => {
    const dep = deployment();
    dep.overrides.updatePublishedPageComment = () => needsConfirmation();
    const res = await reply(dep, { reply: 'Thanks', resolve: true });
    expect(res.structuredContent).toMatchObject({
      status: 'needs_confirmation',
      job: `confirmation:${CONFIRMATION_ID}`,
      note: `The reply was posted (reply_id ${REPLY}). If wait_for_job reports done, call again with resolve: true for comment_id ${REPLY} (the reply).`,
    });
    const reopen = deployment();
    reopen.overrides.updatePublishedPageComment = () => needsConfirmation();
    expect((await reply(reopen, { reply: 'Reopening.', resolve: false })).structuredContent).toMatchObject({
      status: 'needs_confirmation',
      note: `The reply was posted (reply_id ${REPLY}). The job reopens the comment once approved.`,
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
    // A reply posted to a reply roots a separate thread on the server, so the input steers callers to the root.
    expect((tool.inputSchema.properties as Record<string, { description?: string }>).comment_id.description).toMatch(
      /thread_root_id when it is not null, else its id/
    );
  });
});
