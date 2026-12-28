import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SlackAssistantError as SlackError } from '@bike4mind/common/slack/assistantTools';

const { loadSlackUserLink, decryptToken, createSlackUserClient, searchMessages } = vi.hoisted(() => ({
  loadSlackUserLink: vi.fn(),
  decryptToken: vi.fn(),
  createSlackUserClient: vi.fn(),
  searchMessages: vi.fn(),
}));
vi.mock('./slackUserLink', () => ({ loadSlackUserLink }));
vi.mock('../../../security/tokenEncryption', () => ({ decryptToken }));
vi.mock('./slackUserClient', () => ({ createSlackUserClient }));
vi.mock('@bike4mind/database/models/infra/ops/CacheModel', () => ({ cacheRepository: {} }));

const { SlackAssistantError } = await import('@bike4mind/common/slack/assistantTools');
const { readSlackChannelLog } = await import('./channelLog');

const SECRET = 'the-private-words';
const NOW = new Date('2026-03-10T12:00:00.000Z');
const later = (seconds: number) => new Date(NOW.getTime() + seconds * 1000);
const ts = (secondsAgo: number) => `${NOW.getTime() / 1000 - secondsAgo}.000100`;
const DAY = 24 * 60 * 60;

const general = { id: 'C12345678', name: 'general' };
const channel = { ...general, is_im: false, is_mpim: false, is_private: false };
const match = (over: Record<string, unknown> = {}) => ({
  type: 'message',
  channel,
  user: 'U12345678',
  username: 'sam',
  ts: ts(60),
  text: SECRET,
  ...over,
});
const answer = (matches: unknown, total = Array.isArray(matches) ? matches.length : 0) =>
  searchMessages.mockResolvedValue({ ok: true, messages: { matches, total } });
const connected = {
  status: 'connected',
  workspaceName: 'Acme',
  encryptedUserToken: 'sealed',
  installation: { slackAppId: 'A1', slackTeamId: 'T1' },
};

function setup() {
  const deps = {
    store: {
      takeFromCallBudget: vi.fn(async () => ({ granted: true, paused: false, retryAt: NOW })),
      pauseCallBudget: vi.fn(async () => ({ pausedUntil: later(300) })),
    },
    loadSearch: vi.fn(() => import('./searchChannelLog')),
    clock: () => NOW,
    random: () => 0,
  };
  const person = { userId: 'u1', authOrigin: 'session' as const };
  return {
    deps,
    person,
    read: (over: object = general) => readSlackChannelLog({ ...person, channel: { ...general, ...over } }, deps),
    discover: (excludeNames?: string[]) => readSlackChannelLog({ ...person, excludeNames }, deps),
  };
}
const query = () => searchMessages.mock.calls[0][0].query;

const consoleMethods = ['log', 'info', 'warn', 'error', 'debug'] as const;
let consoleSpies: ReturnType<typeof vi.spyOn>[] = [];

beforeEach(() => {
  vi.resetAllMocks();
  loadSlackUserLink.mockResolvedValue(connected);
  decryptToken.mockReturnValue('xoxp-test');
  createSlackUserClient.mockReturnValue({ search: { messages: searchMessages } });
  answer([]);
  consoleSpies = consoleMethods.map(method => vi.spyOn(console, method).mockImplementation(() => undefined));
});
afterEach(() => {
  for (const spy of consoleSpies) expect(spy).not.toHaveBeenCalled();
  vi.restoreAllMocks();
});

describe('readSlackChannelLog for one channel', () => {
  it('makes one counted call on the person token and returns messages of any age, newest first', async () => {
    const { deps, read } = setup();
    const permalink = 'https://acme.slack.com/archives/C12345678/p1773143999000000?thread_ts=1773140000.000100';
    answer([match({ ts: ts(400 * DAY) }), match({ permalink })]);
    const old = {
      ts: ts(400 * DAY),
      channelId: 'C12345678',
      channelName: 'general',
      isPrivate: false,
      userId: 'U12345678',
      userName: 'sam',
      isBot: false,
      text: SECRET,
    };
    expect(await read()).toEqual({
      status: 'ok',
      messages: [{ ...old, ts: ts(60), threadTs: '1773140000.000100' }, old],
      more: false,
    });
    expect(createSlackUserClient).toHaveBeenCalledExactlyOnceWith('xoxp-test');
    expect(searchMessages).toHaveBeenCalledExactlyOnceWith({
      query: 'in:#general',
      count: 100,
      sort: 'timestamp',
      sort_dir: 'desc',
    });
    expect(deps.store.takeFromCallBudget).toHaveBeenCalledExactlyOnceWith(
      'slack-call-budget:A1:T1:search',
      expect.objectContaining({ lane: 'assistant', laneLimit: 12 }),
      NOW
    );
  });

  it('keeps only the channel with the asked id, and none is a normal answer', async () => {
    const { read } = setup();
    answer([match({ channel: { ...channel, id: 'C99999999' } }), match({ ts: ts(90) })], 2);
    expect(await read()).toMatchObject({ messages: [{ ts: ts(90), channelId: 'C12345678' }] });
    answer([match({ channel: { ...channel, id: 'C99999999' } })], 500);
    expect(await read()).toEqual({ status: 'ok', messages: [], more: false });
  });

  it.each([
    ['direct message', { id: 'D12345678', name: 'U99999999', is_im: true, is_private: true }],
    ['direct message flag on the asked id', { is_im: true }],
    ['group message on the asked id', { is_mpim: true, is_private: true }],
    ['group message by name', { name: 'mpdm-a--b--c-1' }],
    ['missing is_mpim', { is_mpim: undefined }],
    ['missing is_private', { is_private: undefined }],
  ])('never returns a %s', async (_kind, over) => {
    const { read } = setup();
    answer([match({ channel: { ...channel, ...over } })]);
    expect(await read()).toEqual({ status: 'ok', messages: [], more: false });
  });

  it('never returns a group message with an older group id', async () => {
    const { read } = setup();
    answer([match({ channel: { ...channel, id: 'G12345678', is_mpim: true, is_private: true } })]);
    expect(await read({ id: 'G12345678' })).toMatchObject({ messages: [] });
  });

  it.each([
    ['without a user id', { user: '', username: 'robot overlord' }, { userName: 'robot overlord' }],
    ['with a bot id', { bot_id: 'B1' }, { userId: 'U12345678', userName: 'sam' }],
    ['by subtype', { user: undefined, subtype: 'bot_message', username: 'ci' }, { userName: 'ci' }],
    ['from Slackbot', { user: 'USLACKBOT', username: 'slackbot' }, { userId: 'USLACKBOT', userName: 'slackbot' }],
  ])('keeps a bot post %s and marks it', async (_kind, over, author) => {
    const { read } = setup();
    answer([match(over)]);
    expect(await read()).toEqual({
      status: 'ok',
      messages: [
        {
          ts: ts(60),
          channelId: 'C12345678',
          channelName: 'general',
          isPrivate: false,
          isBot: true,
          text: SECRET,
          ...author,
        },
      ],
      more: false,
    });
  });

  it.each([
    ['join', { subtype: 'channel_join' }],
    ['topic change', { subtype: 'channel_topic' }],
    ['join by a bot', { subtype: 'bot_add', bot_id: 'B1' }],
    ['message from nobody', { user: undefined, username: undefined }],
    ['malformed author', { user: 'someone' }],
    ['malformed ts', { ts: 'yesterday' }],
  ])('drops a %s', async (_kind, over) => {
    const { read } = setup();
    answer([match(over), null, 'text']);
    expect(await read()).toMatchObject({ status: 'ok', messages: [] });
  });

  it('returns at most 20, once each, and says when there are more', async () => {
    const { read } = setup();
    const rows = Array.from({ length: 21 }, (_, i) => match({ ts: ts(i + 1) }));
    answer(rows);
    const full = await read();
    expect(full).toMatchObject({ status: 'ok', more: true });
    expect(full.status === 'ok' && full.messages.map(m => m.ts)).toEqual(rows.slice(0, 20).map(row => row.ts));
    answer([rows[0], rows[0]], 2);
    const twice = await read();
    expect(twice.status === 'ok' && twice.messages).toHaveLength(1);
    answer(rows.slice(0, 3), 40);
    expect(await read()).toMatchObject({ more: true });
  });

  it('caps one long message', async () => {
    const { read } = setup();
    answer([match({ text: 'x'.repeat(10_000) })]);
    const result = await read();
    expect(result.status === 'ok' && result.messages[0].text.length).toBeLessThan(4_100);
  });
});

const badNames = [
  'general from:sam',
  'general\nin:other',
  'a\u00a0b',
  'a\u200bb',
  'from:sam',
  '"general"',
  "gen'eral",
  '#general',
  '@sam',
  '<@U12345678>',
  'gen*',
  'a,b',
  'a/b',
  '',
  'x'.repeat(81),
];

describe('readSlackChannelLog input checks', () => {
  it.each(['general', 'team-1_x', 'v2.0', 'x'.repeat(80), '\u4e00\u822c', '\u0928\u093f\u092f\u092e', '\u00e9quipe'])(
    'searches the name %s as it is',
    async name => {
      const { read, discover } = setup();
      await read({ name });
      expect(query()).toBe(`in:#${name}`);
      await discover([name]);
      expect(searchMessages.mock.calls[1][0].query).toBe(`after:2026-02-07 -in:#${name}`);
    }
  );

  it.each(badNames)('refuses the name %j with no lookup and no call', async name => {
    const { deps, read } = setup();
    expect(await read({ name })).toEqual({ status: 'unavailable' });
    expect(loadSlackUserLink).not.toHaveBeenCalled();
    expect(deps.store.takeFromCallBudget).not.toHaveBeenCalled();
    expect(searchMessages).not.toHaveBeenCalled();
  });

  it.each(badNames)('keeps the name %j out of the query and leaves out the others', async name => {
    const { discover } = setup();
    await discover([name, 'random']);
    expect(query()).toBe('after:2026-02-07 -in:#random');
  });

  it.each([
    { id: 'D12345678' },
    { id: 'U12345678' },
    { id: 'c12345678' },
    { id: 'C12345678 ' },
    { id: 'C12345678\n' },
    { id: '' },
    { id: undefined },
    { id: ['C12345678'] },
    { name: undefined },
    { name: ['general'] },
  ])('refuses the channel %j with no call', async over => {
    const { read } = setup();
    expect(await read(over)).toEqual({ status: 'unavailable' });
    expect(searchMessages).not.toHaveBeenCalled();
  });
});

describe('readSlackChannelLog without a channel', () => {
  it('names the active channels of the last 30 days once each, without any text', async () => {
    const { discover } = setup();
    const secret = { ...channel, id: 'G12345678', name: 'plans', is_private: true };
    answer([
      match({ channel: secret, user: '', username: 'ci' }),
      match(),
      match({ ts: ts(90) }),
      match({ channel: { ...channel, id: 'C00000001', name: 'random' } }),
      match({ channel: { ...channel, id: 'D12345678', name: 'U99999999', is_im: true } }),
      match({ channel: { ...channel, id: 'G99999999', is_mpim: true, is_private: true } }),
      null,
    ]);
    expect(await discover(['random', 'other'])).toEqual({
      status: 'ok',
      channels: [
        { id: 'G12345678', name: 'plans', isPrivate: true },
        { id: 'C12345678', name: 'general', isPrivate: false },
      ],
    });
    expect(searchMessages).toHaveBeenCalledTimes(1);
    // The named day is left out, and it is a day early to cover every time zone.
    expect(query()).toBe('after:2026-02-07 -in:#random -in:#other');
  });

  it('leaves out at most 20 names', async () => {
    const { discover } = setup();
    await discover(Array.from({ length: 25 }, (_, i) => `room-${i}`));
    expect(query().match(/-in:#/g)).toHaveLength(20);
    await discover();
    expect(searchMessages.mock.calls[1][0].query).toBe('after:2026-02-07');
  });
});

describe('readSlackChannelLog access and budget', () => {
  it.each(['apiKey', 'internal'] as const)('gives a %s caller nothing, without a lookup', async authOrigin => {
    const { deps, person } = setup();
    expect(await readSlackChannelLog({ ...person, authOrigin, channel: general }, deps)).toEqual({
      status: 'not_connected',
    });
    expect(await readSlackChannelLog({ ...person, authOrigin }, deps)).toEqual({ status: 'not_connected' });
    expect(loadSlackUserLink).not.toHaveBeenCalled();
    expect(searchMessages).not.toHaveBeenCalled();
  });

  it.each(['not_connected', 'needs_reconnect', 'workspace_not_installed'])('reports a %s link', async status => {
    loadSlackUserLink.mockResolvedValue({ ...connected, status, encryptedUserToken: null, installation: null });
    const { deps, read } = setup();
    expect(await read()).toEqual({ status });
    expect(deps.store.takeFromCallBudget).not.toHaveBeenCalled();
    expect(deps.loadSearch).not.toHaveBeenCalled();
  });

  it('makes no call when the link cannot be loaded, opened or attributed', async () => {
    const { read } = setup();
    loadSlackUserLink.mockRejectedValueOnce(new Error('down'));
    expect(await read()).toEqual({ status: 'unavailable' });
    decryptToken.mockReturnValueOnce(null);
    expect(await read()).toEqual({ status: 'needs_reconnect' });
    loadSlackUserLink.mockResolvedValueOnce({ ...connected, installation: null });
    expect(await read()).toEqual({ status: 'unavailable' });
    expect(searchMessages).not.toHaveBeenCalled();
  });

  it.each([
    ['used up', false],
    ['paused', true],
  ])('is busy, without a call, when the budget is %s', async (_kind, paused) => {
    const { deps, read, discover } = setup();
    deps.store.takeFromCallBudget.mockResolvedValue({ granted: false, paused, retryAt: later(30) });
    const busy = { status: 'busy', retryAt: later(30).toISOString() };
    expect(await read()).toEqual(busy);
    expect(await discover()).toEqual(busy);
    // Not loaded either, which keeps the Slack SDK out until a call is allowed.
    expect(deps.loadSearch).not.toHaveBeenCalled();
    expect(searchMessages).not.toHaveBeenCalled();
  });

  it('goes ahead when the store cannot answer', async () => {
    const { deps, read } = setup();
    deps.store.takeFromCallBudget.mockRejectedValue(new Error('down'));
    answer([match()]);
    expect(await read()).toMatchObject({ status: 'ok', messages: [{ text: SECRET }] });
    expect(searchMessages).toHaveBeenCalledTimes(1);
  });

  it('pauses the workspace when Slack says rate limited, without a second call', async () => {
    const { deps, read } = setup();
    searchMessages.mockRejectedValue(new SlackAssistantError('rate_limited', { retryAfterSeconds: 290 }));
    expect(await read()).toEqual({ status: 'busy', retryAt: later(300).toISOString() });
    expect(deps.store.pauseCallBudget).toHaveBeenCalledExactlyOnceWith(
      'slack-call-budget:A1:T1:search',
      expect.objectContaining({ pauseMs: 290_000 }),
      NOW
    );
    expect(searchMessages).toHaveBeenCalledTimes(1);
  });

  it.each([
    [290, 290],
    [undefined, 60],
  ])('still says when to ask again if the pause cannot be stored (%s)', async (retryAfterSeconds, wait) => {
    const { deps, read } = setup();
    deps.store.pauseCallBudget.mockRejectedValue(new Error('down'));
    searchMessages.mockRejectedValue(new SlackAssistantError('rate_limited', { retryAfterSeconds }));
    expect(await read()).toEqual({ status: 'busy', retryAt: later(wait).toISOString() });
  });

  it.each<[SlackError | Error, string]>([
    [new SlackAssistantError('not_connected'), 'needs_reconnect'],
    [new SlackAssistantError('missing_scope'), 'needs_reconnect'],
    [new SlackAssistantError('not_accessible'), 'unavailable'],
    [new Error(SECRET), 'unavailable'],
  ])('maps a failed call to a status only', async (error, status) => {
    const { read } = setup();
    searchMessages.mockRejectedValue(error);
    expect(await read()).toEqual({ status });
  });

  it('treats an answer without a result list as unavailable, not as empty', async () => {
    const { read } = setup();
    answer(undefined);
    expect(await read()).toEqual({ status: 'unavailable' });
  });
});
