import { describe, expect, it, vi } from 'vitest';
import type { WebClient } from '@slack/web-api';
import { SlackAssistantError } from '@bike4mind/common/slack/assistantTools';
import { FIND_USER_MAX_PAGES, SlackWebApiAssistantBackend, toSlackAssistantError } from './webApiBackend';

const platformError = (error: string) =>
  Object.assign(new Error('x'), { code: 'slack_webapi_platform_error', data: { ok: false, error } });

function fakeClient(overrides: Record<string, Record<string, unknown>> = {}) {
  return {
    search: { messages: vi.fn() },
    conversations: { history: vi.fn(async () => ({ messages: [] })), replies: vi.fn(async () => ({ messages: [] })) },
    users: {
      info: vi.fn(async () => ({ user: { id: 'U1', name: 'sam', profile: { display_name: 'Sam' } } })),
      list: vi.fn(),
    },
    ...overrides,
  } as unknown as WebClient & {
    search: { messages: ReturnType<typeof vi.fn> };
    conversations: { history: ReturnType<typeof vi.fn>; replies: ReturnType<typeof vi.fn> };
    users: { info: ReturnType<typeof vi.fn>; list: ReturnType<typeof vi.fn> };
  };
}

describe('toSlackAssistantError', () => {
  it.each([
    ['invalid_auth', 'not_connected'],
    ['token_revoked', 'not_connected'],
    ['missing_scope', 'missing_scope'],
    ['channel_not_found', 'not_accessible'],
    ['not_in_channel', 'not_accessible'],
    ['thread_not_found', 'not_found'],
    ['ratelimited', 'rate_limited'],
    ['internal_error', 'unavailable'],
  ])('maps %s to %s', (slackError, code) => {
    expect(toSlackAssistantError(platformError(slackError)).code).toBe(code);
  });

  it('maps a rejected rate-limited call with its wait', () => {
    const error = toSlackAssistantError({ code: 'slack_webapi_rate_limited_error', retryAfter: 12 });
    expect(error.code).toBe('rate_limited');
    expect(error.message).toContain('12 seconds');
  });

  it('never carries the original error text', () => {
    const error = toSlackAssistantError(
      Object.assign(new Error('secret message body'), { code: 'slack_webapi_request_error' })
    );
    expect(error.message).not.toContain('secret');
  });
});

describe('SlackWebApiAssistantBackend', () => {
  it('reads a reply by its exact ts, not the thread root Slack returns first', async () => {
    const client = fakeClient();
    client.conversations.replies.mockResolvedValue({
      messages: [
        { ts: '1.000001', text: 'root', user: 'U1', reply_count: 3 },
        { ts: '1.000003', text: 'the reply', user: 'U1', thread_ts: '1.000001' },
      ],
    });
    const message = await new SlackWebApiAssistantBackend(client).readMessage({
      channelId: 'C1',
      messageTs: '1.000003',
      threadTs: '1.000001',
    });
    expect(message).toMatchObject({ text: 'the reply', userName: 'Sam' });
    expect(client.conversations.history).not.toHaveBeenCalled();
    expect(client.conversations.replies).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: 'C1',
        ts: '1.000001',
        oldest: '1.000003',
        latest: '1.000003',
        inclusive: true,
      })
    );
  });

  it('returns null rather than a neighbour when no message has that ts', async () => {
    const client = fakeClient();
    client.conversations.history.mockResolvedValue({ messages: [{ ts: '1.000009', text: 'other' }] });
    client.conversations.replies.mockRejectedValue(platformError('thread_not_found'));
    expect(
      await new SlackWebApiAssistantBackend(client).readMessage({ channelId: 'C1', messageTs: '1.000003' })
    ).toBeNull();
  });

  it('surfaces an inaccessible channel as a SlackAssistantError', async () => {
    const client = fakeClient();
    client.conversations.history.mockRejectedValue(platformError('channel_not_found'));
    await expect(
      new SlackWebApiAssistantBackend(client).readMessage({ channelId: 'C1', messageTs: '1.000003' })
    ).rejects.toEqual(expect.objectContaining({ code: 'not_accessible' }));
  });

  it('counts a thread from its root reply_count', async () => {
    const client = fakeClient();
    client.conversations.replies.mockResolvedValue({
      messages: [
        { ts: '1.000001', text: 'root', user: 'U1', reply_count: 8 },
        { ts: '1.000002', text: 'r1', user: 'U1' },
      ],
    });
    const result = await new SlackWebApiAssistantBackend(client).readThread({
      ref: { channelId: 'C1', messageTs: '1.000001' },
      limit: 2,
    });
    expect(result.total).toBe(9);
    expect(result.messages).toHaveLength(2);
  });

  it('follows a reply linked without thread_ts to its root', async () => {
    const client = fakeClient();
    client.conversations.replies
      .mockResolvedValueOnce({ messages: [{ ts: '1.000005', text: 'r', thread_ts: '1.000001' }] })
      .mockResolvedValueOnce({
        messages: [
          { ts: '1.000001', text: 'root', reply_count: 1 },
          { ts: '1.000005', text: 'r' },
        ],
      });
    const result = await new SlackWebApiAssistantBackend(client).readThread({
      ref: { channelId: 'C1', messageTs: '1.000005' },
      limit: 50,
    });
    expect(client.conversations.replies).toHaveBeenLastCalledWith(expect.objectContaining({ ts: '1.000001' }));
    expect(result.messages.map(m => m.text)).toEqual(['root', 'r']);
  });

  it('ranks exact name matches first and says when it stopped paging early', async () => {
    const client = fakeClient();
    client.users.list.mockResolvedValue({
      members: [
        { id: 'U2', name: 'samantha', profile: {} },
        { id: 'U3', name: 'sam', profile: {} },
        { id: 'U4', name: 'alex', profile: {} },
      ],
      response_metadata: { next_cursor: 'more' },
    });
    const result = await new SlackWebApiAssistantBackend(client).findUser({ query: 'Sam', limit: 5 });
    expect(result.users.map(u => u.id)).toEqual(['U3', 'U2']);
    expect(result.searchedAllMembers).toBe(false);
    expect(client.users.list).toHaveBeenCalledTimes(FIND_USER_MAX_PAGES);
  });

  it('looks a user id up directly', async () => {
    const client = fakeClient();
    const result = await new SlackWebApiAssistantBackend(client).findUser({ query: '@U012AB3CD', limit: 5 });
    expect(client.users.info).toHaveBeenCalledWith({ user: 'U012AB3CD' });
    expect(result).toEqual({ users: [expect.objectContaining({ id: 'U1' })], total: 1, searchedAllMembers: true });
  });

  it('keeps a thread from search results and the total Slack reports', async () => {
    const client = fakeClient();
    client.search.messages.mockResolvedValue({
      messages: {
        total: 57,
        matches: [
          {
            ts: '1.000005',
            text: 'hit',
            user: 'U1',
            username: 'sam',
            channel: { id: 'C1', name: 'eng' },
            permalink: 'https://a.slack.com/archives/C1AB/p1712345699000100?thread_ts=1712345678.123456',
          },
        ],
      },
    });
    const result = await new SlackWebApiAssistantBackend(client).searchMessages({ query: 'hit', limit: 20 });
    expect(result.total).toBe(57);
    expect(result.messages[0]).toMatchObject({ channelName: 'eng', threadTs: '1712345678.123456' });
  });

  it('is a SlackAssistantError for every Slack failure', async () => {
    const client = fakeClient();
    client.search.messages.mockRejectedValue(platformError('missing_scope'));
    await expect(
      new SlackWebApiAssistantBackend(client).searchMessages({ query: 'x', limit: 1 })
    ).rejects.toBeInstanceOf(SlackAssistantError);
  });

  it('searches an all-caps name by name, not as a user id', async () => {
    const client = fakeClient();
    client.users.list.mockResolvedValue({ members: [{ id: 'U9', name: 'will', profile: {} }] });
    const result = await new SlackWebApiAssistantBackend(client).findUser({ query: 'WILL', limit: 5 });
    expect(client.users.info).not.toHaveBeenCalled();
    expect(result.users.map(u => u.id)).toEqual(['U9']);
  });

  it('reports an unknown user id as no match', async () => {
    const client = fakeClient();
    client.users.info.mockRejectedValue(platformError('user_not_found'));
    const result = await new SlackWebApiAssistantBackend(client).findUser({ query: 'U012AB3CD', limit: 5 });
    expect(result).toEqual({ users: [], total: 0, searchedAllMembers: true });
  });

  it('reads an attachment-only post through its fallback text and file names', async () => {
    const client = fakeClient();
    client.conversations.history.mockResolvedValue({
      messages: [
        {
          ts: '1.000003',
          text: '',
          bot_id: 'B1',
          attachments: [{ fallback: 'Alert: disk full' }],
          files: [{ name: 'log.txt' }],
        },
      ],
    });
    const message = await new SlackWebApiAssistantBackend(client).readMessage({
      channelId: 'C1',
      messageTs: '1.000003',
    });
    expect(message?.text).toBe('Alert: disk full\n[file: log.txt]');
  });
});
