import { describe, expect, it } from 'vitest';
import {
  FindUserInputSchema,
  parseSlackPermalink,
  ReadMessageInputSchema,
  ReadThreadInputSchema,
  SearchMessagesInputSchema,
  SLACK_ASSISTANT_TOOL_PARAMETERS,
  SlackAssistantError,
} from './assistantTools';

describe('SLACK_ASSISTANT_TOOL_PARAMETERS', () => {
  it.each([
    ['search_messages', SearchMessagesInputSchema],
    ['read_message', ReadMessageInputSchema],
    ['read_thread', ReadThreadInputSchema],
    ['find_user', FindUserInputSchema],
  ] as const)('%s offers the model exactly the fields its Zod schema accepts', (name, schema) => {
    const parameters = SLACK_ASSISTANT_TOOL_PARAMETERS[name];
    expect(Object.keys(parameters.properties).sort()).toEqual(Object.keys(schema.shape).sort());
    const required = Object.entries(schema.shape)
      .filter(([, field]) => !field.safeParse(undefined).success)
      .map(([key]) => key);
    expect([...parameters.required].sort()).toEqual(required.sort());
  });
});

describe('parseSlackPermalink', () => {
  it('reads a top-level message link', () => {
    expect(parseSlackPermalink('https://acme.slack.com/archives/C024BE91L/p1712345678123456')).toEqual({
      channelId: 'C024BE91L',
      messageTs: '1712345678.123456',
    });
  });

  it('reads a reply link with its thread root', () => {
    expect(
      parseSlackPermalink(
        'https://acme.slack.com/archives/C024BE91L/p1712345699000100?thread_ts=1712345678.123456&cid=C024BE91L'
      )
    ).toEqual({ channelId: 'C024BE91L', messageTs: '1712345699.000100', threadTs: '1712345678.123456' });
  });

  it('drops a thread_ts that names the message itself', () => {
    expect(
      parseSlackPermalink('https://acme.slack.com/archives/C024BE91L/p1712345678123456?thread_ts=1712345678.123456')
    ).toEqual({ channelId: 'C024BE91L', messageTs: '1712345678.123456' });
  });

  it.each([
    ['another host', 'https://acme.slack.com.evil.example/archives/C024BE91L/p1712345678123456'],
    ['plain http', 'http://acme.slack.com/archives/C024BE91L/p1712345678123456'],
    ['not a message path', 'https://acme.slack.com/client/T1/C024BE91L'],
    ['a malformed ts', 'https://acme.slack.com/archives/C024BE91L/p17123'],
    ['a malformed thread_ts', 'https://acme.slack.com/archives/C024BE91L/p1712345678123456?thread_ts=abc'],
    ['a bad channel id', 'https://acme.slack.com/archives/general/p1712345678123456'],
    ['not a URL', 'see the thread above'],
  ])('rejects %s', (_label, link) => {
    expect(parseSlackPermalink(link)).toBeNull();
  });
});

describe('SlackAssistantError', () => {
  it('adds the wait Slack asked for to a throttle note', () => {
    expect(new SlackAssistantError('rate_limited', { retryAfterSeconds: 30 }).message).toContain('wait 30 seconds');
  });

  it('echoes only a well-formed Slack error code', () => {
    expect(new SlackAssistantError('unavailable', { slackError: 'internal_error' }).message).toContain(
      '(Slack error: internal_error)'
    );
    expect(new SlackAssistantError('unavailable', { slackError: 'Bad <stuff> here' }).message).not.toContain('stuff');
  });
});
