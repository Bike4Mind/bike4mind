import { describe, expect, it, vi } from 'vitest';
import { SlackAssistantError, type SlackAssistantBackend } from '@bike4mind/common';
import type { ToolContext } from '../../base/types';
import { findUserTool, MAX_SLACK_RESULT_CHARS, readMessageTool, readThreadTool, searchMessagesTool } from '.';

function backend(overrides: Partial<SlackAssistantBackend> = {}): SlackAssistantBackend {
  return {
    searchMessages: vi.fn(async () => ({ messages: [], total: 0 })),
    readMessage: vi.fn(async () => null),
    readThread: vi.fn(async () => ({ messages: [], total: 0 })),
    findUser: vi.fn(async () => ({ users: [], total: 0, searchedAllMembers: true })),
    ...overrides,
  };
}

function run(tool: typeof searchMessagesTool, slackAssistant: SlackAssistantBackend | undefined, input: unknown) {
  const built = tool.implementation({ slackAssistant } as unknown as Omit<ToolContext, 'config'>, undefined);
  return built.toolFn(input) as Promise<string>;
}

const message = { channelId: 'C1', ts: '1712345678.123456', text: 'hello', userId: 'U1' };
const LINK = 'https://acme.slack.com/archives/C1AB/p1712345678123456';

describe('Slack read tools', () => {
  it('say Slack is not connected when the host supplied no backend', async () => {
    expect(await run(searchMessagesTool, undefined, { query: 'x' })).toContain('Slack is not connected');
  });

  it('say in plain words when search results were cut to the limit', async () => {
    const searchMessages = vi.fn(async () => ({ messages: Array(20).fill(message), total: 57 }));
    const output = JSON.parse(await run(searchMessagesTool, backend({ searchMessages }), { query: 'deploy' }));
    expect(output.note).toBe('Showing the latest 20 of 57 matching messages.');
    expect(searchMessages).toHaveBeenCalledWith({ query: 'deploy', limit: 20 });
  });

  it('add no note when everything fit', async () => {
    const searchMessages = vi.fn(async () => ({ messages: [message], total: 1 }));
    const output = JSON.parse(await run(searchMessagesTool, backend({ searchMessages }), { query: 'deploy' }));
    expect(output.note).toBeUndefined();
  });

  it('turn a Slack failure into its plain-words message', async () => {
    const searchMessages = vi.fn(async () => {
      throw new SlackAssistantError('missing_scope');
    });
    expect(await run(searchMessagesTool, backend({ searchMessages }), { query: 'x' })).toContain(
      'missing a permission'
    );
  });

  it('rethrow anything that is not a Slack failure', async () => {
    const searchMessages = vi.fn(async () => {
      throw new TypeError('bug');
    });
    await expect(run(searchMessagesTool, backend({ searchMessages }), { query: 'x' })).rejects.toThrow('bug');
  });

  it('refuse a link that is not a Slack message link without calling Slack', async () => {
    const readMessage = vi.fn();
    expect(await run(readMessageTool, backend({ readMessage }), { permalink: 'https://example.com/x' })).toContain(
      'not a Slack message link'
    );
    expect(readMessage).not.toHaveBeenCalled();
  });

  it('read one message by its parsed link', async () => {
    const readMessage = vi.fn(async () => message);
    const output = JSON.parse(await run(readMessageTool, backend({ readMessage }), { permalink: LINK }));
    expect(readMessage).toHaveBeenCalledWith({ channelId: 'C1AB', messageTs: '1712345678.123456' });
    expect(output.message).toMatchObject({ text: 'hello', permalink: LINK });
  });

  it('say so when no message sits at the link', async () => {
    expect(await run(readMessageTool, backend(), { permalink: LINK })).toContain('no message at that link');
  });

  it('note a thread cut to its limit', async () => {
    const readThread = vi.fn(async () => ({ messages: Array(5).fill(message), total: 9 }));
    const output = JSON.parse(await run(readThreadTool, backend({ readThread }), { permalink: LINK, limit: 5 }));
    expect(output.note).toBe('Showing the first 5 of 9 messages in this thread.');
  });

  it('say when the member search stopped early', async () => {
    const findUser = vi.fn(async () => ({ users: [], total: 0, searchedAllMembers: false }));
    expect(await run(findUserTool, backend({ findUser }), { query: 'sam' })).toContain('only part of its member list');
  });

  it('note people cut to the limit', async () => {
    const user = { id: 'U1', name: 'sam', isBot: false, deleted: false };
    const findUser = vi.fn(async () => ({ users: Array(5).fill(user), total: 12, searchedAllMembers: true }));
    const output = JSON.parse(await run(findUserTool, backend({ findUser }), { query: 'sam' }));
    expect(output.note).toBe('Showing the best 5 of 12 matching people.');
  });

  it('answer an out-of-range limit in plain words, without echoing the input', async () => {
    const output = await run(searchMessagesTool, backend(), { query: 'secret words', limit: 500 });
    expect(output).toContain('Invalid search_messages input (limit)');
    expect(output).not.toContain('secret words');
  });

  it('keep one result under the size cap and say the rest did not fit', async () => {
    const long = { ...message, text: 'x'.repeat(3900) };
    const readThread = vi.fn(async () => ({ messages: Array(200).fill(long), total: 200 }));
    const raw = await run(readThreadTool, backend({ readThread }), { permalink: LINK, limit: 200 });
    expect(raw.length).toBeLessThanOrEqual(MAX_SLACK_RESULT_CHARS);
    const output = JSON.parse(raw);
    expect(output.messages.length).toBeLessThan(200);
    expect(output.note).toMatch(/^Showing the first \d+ of 200 messages in this thread\. The rest did not fit/);
  });
});
