import { describe, expect, it } from 'vitest';
import { json, makeCtx, mockTransport } from '../testUtils';
import { chatReplyJob, chatReplyStatus } from './chatReply';
import { imageJob, imageJobStatus } from './imageJob';
import { parseJob } from './registry';

const ID = '65a0000000000000000000aa';
const BASE = 'https://app.example.com';
const signal = new AbortController().signal;
const ctxAnswering = (status: number, body?: unknown) => {
  const transport = mockTransport(async () => json(status, body));
  return { transport, ctx: makeCtx({ transport }) };
};

describe('image_job', () => {
  const ready = {
    availability: 'ready',
    url: 'https://cdn/x.png',
    expires_at: 'T',
    content_type: 'image/png',
    file_id: 'f1',
  };

  it('is parsed from its job id', () => {
    expect(parseJob(`image_job:${ID}`)).toMatchObject({ kind: imageJob, id: ID });
    expect(typeof parseJob('image_job:abc')).toBe('string');
  });

  it.each([
    [{ state: 'running' }, 'pending'],
    [{ state: 'storing' }, 'pending'],
    [{ state: 'succeeded', output: { ...ready, availability: 'pending_scan', url: null } }, 'pending'],
    [{ state: 'succeeded', output: { ...ready, availability: 'unavailable', url: null } }, 'failed'],
    [{ state: 'cancelled' }, 'cancelled'],
    [{ state: 'something_new' }, 'pending'],
  ])('maps %j to %s', (body, state) => {
    expect(imageJobStatus(body).state).toBe(state);
  });

  it('returns the download on success', () => {
    expect(imageJobStatus({ id: ID, state: 'succeeded', output: ready })).toEqual({
      state: 'done',
      result: { image_job_id: ID, file_id: 'f1', url: 'https://cdn/x.png', expires_at: 'T', content_type: 'image/png' },
    });
  });

  it.each(['failed', 'blocked'])('reports a %s job with its code', state => {
    expect(imageJobStatus({ state, error: { code: 'content_blocked', message: 'No.' } })).toEqual({
      state: 'failed',
      error: 'No. (content_blocked)',
    });
  });

  it('polls getImageJob, failing on 404 and throwing on a transient status', async () => {
    const { transport, ctx } = ctxAnswering(404);
    expect((await imageJob.poll(ID, ctx, signal)).state).toBe('failed');
    expect(transport.call).toHaveBeenCalledWith('getImageJob', { params: { id: ID }, signal });
    for (const status of [408, 429, 503])
      await expect(imageJob.poll(ID, ctxAnswering(status).ctx, signal)).rejects.toThrow();
  });

  it('cancels a pending job, reports a finished one as not stopped, and refuses a rendering sync one', async () => {
    const { transport, ctx } = ctxAnswering(200, { state: 'pending' });
    expect(await imageJob.stop(ID, ctx, signal)).toBe(true);
    expect(transport.call).toHaveBeenCalledWith('cancelImageJob', { params: { id: ID }, signal });
    expect(await imageJob.stop(ID, ctxAnswering(404).ctx, signal)).toBe(false);
    await expect(imageJob.stop(ID, ctxAnswering(409).ctx, signal)).rejects.toThrow(/already rendering/);
  });

  it('cancels a running job on an async model: the route accepts it and answers still running', async () => {
    expect(await imageJob.stop(ID, ctxAnswering(200, { state: 'running' }).ctx, signal)).toBe(true);
  });

  it.each(['succeeded', 'failed', 'blocked', 'unavailable', 'storing', 'cancelled'])(
    'reports a job already %s as not stopped',
    async state => {
      expect(await imageJob.stop(ID, ctxAnswering(200, { state }).ctx, signal)).toBe(false);
    }
  );
});

describe('chat_reply', () => {
  it('is parsed from its job id', () => {
    expect(parseJob(`chat_reply:${ID}`)).toMatchObject({ kind: chatReplyJob, id: ID });
  });

  it.each(['pending', 'running', undefined])('keeps a %s quest pending', status => {
    expect(chatReplyStatus({ status }, BASE).state).toBe('pending');
  });

  it('returns the reply and notebook of a finished turn', () => {
    expect(chatReplyStatus({ id: ID, status: 'done', type: 'message', reply: 'Hi.', sessionId: 's1' }, BASE)).toEqual({
      state: 'done',
      result: { notebook_id: 's1', quest_id: ID, reply: 'Hi.' },
    });
  });

  it('names the fallback model that answered', () => {
    const status = chatReplyStatus({ status: 'done', reply: 'Hi.', fallbackInfo: { fallbackModel: 'm2' } }, BASE);
    expect(status.result).toMatchObject({ answered_by_fallback_model: 'm2' });
  });

  it('fails an error turn with its code, and a stopped one', () => {
    expect(
      chatReplyStatus({ status: 'done', type: 'error', errorCode: 'context_too_long', reply: 'Too long.' }, BASE)
    ).toEqual({ state: 'failed', error: 'Too long. (context_too_long)' });
    expect(chatReplyStatus({ status: 'stopped' }, BASE).state).toBe('failed');
  });

  it.each([
    ['insufficient_credits', /Not enough credits to finish the reply\. The user can add credits at https:\/\/app/],
    ['run_budget_exhausted', /Not enough credits to finish the reply/],
    ['spend_frozen', /Spending is paused on this account, so it cannot finish the reply\. .*support at https:\/\/app/],
  ])('gives a turn that failed with %s the billing fix, through poll as wait_for_job uses it', async (code, text) => {
    const { ctx } = ctxAnswering(200, { status: 'done', type: 'error', errorCode: code, reply: 'Out.' });
    const status = await chatReplyJob.poll(ID, ctx, signal);
    expect(status.state).toBe('failed');
    expect(status.error).toMatch(text);
  });

  it('polls getQuest and stops through stopQuest', async () => {
    const poll = ctxAnswering(200, { status: 'running' });
    expect((await chatReplyJob.poll(ID, poll.ctx, signal)).state).toBe('pending');
    expect(poll.transport.call).toHaveBeenCalledWith('getQuest', { params: { id: ID }, signal });
    await expect(chatReplyJob.poll(ID, ctxAnswering(502).ctx, signal)).rejects.toThrow();

    expect(await chatReplyJob.stop(ID, ctxAnswering(404).ctx, signal)).toBe(false);
  });

  const stopCtx = (before: string, after: string) => {
    const transport = mockTransport(async op =>
      op === 'getQuest' ? json(200, { id: ID, status: before }) : json(200, { id: ID, status: after })
    );
    return { transport, ctx: makeCtx({ transport }) };
  };

  it('stops a running turn through stopQuest', async () => {
    const { transport, ctx } = stopCtx('running', 'stopped');
    expect(await chatReplyJob.stop(ID, ctx, signal)).toBe(true);
    expect(transport.call).toHaveBeenCalledWith('stopQuest', { params: { id: ID }, signal });
  });

  it.each([
    ['already stopped', 'stopped', 'stopped'],
    ['already done', 'done', 'done'],
    ['finished before the stop landed', 'running', 'done'],
  ])('reports a turn %s as not stopped', async (_label, before, after) => {
    const { transport, ctx } = stopCtx(before, after);
    expect(await chatReplyJob.stop(ID, ctx, signal)).toBe(false);
    if (before === 'running') expect(transport.call).toHaveBeenCalledWith('stopQuest', { params: { id: ID }, signal });
    else expect(transport.call).not.toHaveBeenCalledWith('stopQuest', expect.anything());
  });

  it('still stops the turn when the pre-read throws', async () => {
    const transport = mockTransport(async op => {
      if (op === 'getQuest') throw new Error('fetch failed');
      return json(200, { id: ID, status: 'stopped' });
    });
    expect(await chatReplyJob.stop(ID, makeCtx({ transport }), signal)).toBe(true);
    expect(transport.call).toHaveBeenCalledWith('stopQuest', { params: { id: ID }, signal });
  });
});
