import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@bike4mind/database/models/infra/ops/CacheModel', () => ({ cacheRepository: {} }));

// The real Slack client over real HTTP, pointed at a local server.
let baseUrl = '';
vi.mock('./slackUserClient', async () => {
  const { WebClient } = await vi.importActual<typeof import('@slack/web-api')>('@slack/web-api');
  return {
    createSlackUserClient: (token: string) =>
      new WebClient(token, { slackApiUrl: baseUrl, rejectRateLimitedCalls: true, retryConfig: { retries: 0 } }),
  };
});

const { searchRecentChannelMessages } = await import('./searchRecentChannelMessages');

let server: Server;
let requests: { path?: string; auth?: string; body: URLSearchParams }[] = [];
let respond: (res: ServerResponse) => void;

const SECRET = 'the-private-words';
const NOW = Date.parse('2026-03-10T12:00:00.000Z');
const HOUR = 60 * 60_000;
const ts = (ms: number, micros = '000') => `${Math.floor(ms / 1000)}.${String(ms % 1000).padStart(3, '0')}${micros}`;

const channel = { id: 'C12345678', name: 'general', is_im: false, is_mpim: false, is_private: false };
const match = (over: Record<string, unknown> = {}) => ({
  type: 'message',
  channel,
  user: 'U12345678',
  username: 'sam',
  ts: ts(NOW - 1_000),
  text: SECRET,
  ...over,
});
const answer = (matches: unknown, total = Array.isArray(matches) ? matches.length : 0) => {
  respond = res => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ ok: true, messages: { matches, total } }));
  };
};
const read = (hours = 1) => searchRecentChannelMessages({ token: 'xoxp-test', windowStartMs: NOW - hours * HOUR });

const consoleMethods = ['log', 'info', 'warn', 'error', 'debug'] as const;
let logged: string[] = [];

beforeAll(async () => {
  server = createServer((req: IncomingMessage, res) => {
    let body = '';
    req.on('data', chunk => (body += chunk));
    req.on('end', () => {
      requests.push({ path: req.url, auth: req.headers.authorization, body: new URLSearchParams(body) });
      respond(res);
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/`;
});
afterAll(() => new Promise(resolve => server.close(resolve)));

beforeEach(() => {
  requests = [];
  logged = [];
  for (const method of consoleMethods) {
    vi.spyOn(console, method).mockImplementation((...args) => void logged.push(args.map(String).join(' ')));
  }
});
afterEach(() => {
  vi.restoreAllMocks();
  expect(logged.join('\n')).not.toContain(SECRET);
});

describe('searchRecentChannelMessages', () => {
  it('makes one search call on the person token and returns the contract shape', async () => {
    const permalink = 'https://acme.slack.com/archives/C12345678/p1773143999000000?thread_ts=1773140000.000100';
    answer([match({ permalink })]);
    expect(await read()).toEqual({
      messages: [
        {
          ts: ts(NOW - 1_000),
          threadTs: '1773140000.000100',
          channelId: 'C12345678',
          channelName: 'general',
          isPrivate: false,
          userId: 'U12345678',
          userName: 'sam',
          text: SECRET,
        },
      ],
      truncated: false,
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ path: '/api/search.messages', auth: 'Bearer xoxp-test' });
    expect(Object.fromEntries(requests[0].body)).toEqual({
      query: 'after:2026-03-08',
      count: '100',
      sort: 'timestamp',
      sort_dir: 'desc',
    });
  });

  it.each([
    ['public channel', {}, true],
    ['private channel', { is_private: true }, true],
    ['public channel as documented, without is_im', { is_im: undefined }, true],
    ['older private channel', { id: 'G12345678', is_private: true, is_channel: false, is_group: true }, true],
    ['direct message', { id: 'D12345678', name: 'U99999999', is_im: true, is_private: true }, false],
    ['direct message id with channel fields', { id: 'D12345678' }, false],
    ['direct message flag on a channel id', { is_im: true }, false],
    ['direct message named by a person', { name: 'U99999999' }, false],
    ['direct message with a user', { user: 'U99999999' }, false],
    ['group message', { id: 'G12345678', is_mpim: true, is_private: true }, false],
    ['group message on a C id', { is_mpim: true, is_private: true }, false],
    ['group message by name only', { name: 'mpdm-a--b--c-1' }, false],
    ['G id without is_im', { id: 'G12345678', is_im: undefined, is_private: true }, false],
    ['G id that is not private', { id: 'G12345678' }, false],
    ['missing is_mpim', { is_mpim: undefined }, false],
    ['missing is_private', { is_private: undefined }, false],
    ['is_im of the wrong type', { is_im: 'false' }, false],
    ['is_mpim of the wrong type', { is_mpim: 0 }, false],
    ['is_private of the wrong type', { is_private: 'no' }, false],
    ['not a channel and not a group', { is_channel: false }, false],
    ['missing id', { id: undefined }, false],
    ['unknown id kind', { id: 'X12345678' }, false],
    ['missing name', { name: undefined }, false],
  ])('%s: kept = %s', async (_kind, over, kept) => {
    answer([match({ channel: { ...channel, ...over } })]);
    expect((await read()).messages).toHaveLength(kept ? 1 : 0);
  });

  it.each([
    ['im type', { type: 'im' }],
    ['is_mpim on the match', { is_mpim: true }],
    ['bot id', { bot_id: 'B1' }],
    ['bot without a user', { user: '', username: 'robot overlord' }],
    ['missing user', { user: undefined }],
    ['slackbot', { user: 'USLACKBOT' }],
    ['bot post', { subtype: 'bot_message' }],
    ['join', { subtype: 'channel_join' }],
    ['missing channel', { channel: undefined }],
    ['channel id only', { channel: 'C12345678' }],
    ['missing ts', { ts: undefined }],
    ['malformed ts', { ts: 'yesterday' }],
    ['numeric ts', { ts: NOW / 1000 }],
  ])('drops: %s', async (_kind, over) => {
    answer([match(over), null, 'text', match({ ts: ts(NOW - 2_000) })]);
    expect((await read()).messages.map(m => m.ts)).toEqual([ts(NOW - 2_000)]);
  });

  it('filters to the exact window, newest first, once each', async () => {
    const start = NOW - HOUR;
    answer([
      match({ ts: ts(start) }),
      match({ ts: ts(NOW - 5) }),
      match({ ts: ts(NOW - 5) }),
      match({ ts: ts(start - 1, '999') }),
      match({ ts: ts(start, '001') }),
    ]);
    expect((await read()).messages.map(m => m.ts)).toEqual([ts(NOW - 5), ts(start, '001'), ts(start)]);
  });

  it('asks from a day that covers the window in every time zone', async () => {
    answer([]);
    const localDate = (ms: number, offsetHours: number) => new Date(ms + offsetHours * HOUR).toISOString().slice(0, 10);
    for (let hour = 0; hour < 24; hour++) {
      const windowStartMs = Date.parse('2026-03-01T00:00:00.000Z') + hour * HOUR;
      await searchRecentChannelMessages({ token: 'xoxp-test', windowStartMs });
      const after = requests.at(-1)?.body.get('query')?.replace('after:', '') ?? '';
      // The named day itself is left out, so it must be before the window's first day everywhere.
      for (let offset = -12; offset <= 14; offset++) expect(after < localDate(windowStartMs, offset)).toBe(true);
    }
  });

  it('says truncated only when the page ended inside the window', async () => {
    answer([match(), match({ ts: ts(NOW - 2_000) })], 5);
    expect((await read()).truncated).toBe(true);
    answer([match(), match({ ts: ts(NOW - 2 * HOUR) })], 5);
    expect((await read()).truncated).toBe(false);
    // Direct messages are dropped but still filled the page.
    answer([match({ channel: { ...channel, id: 'D12345678' } })], 5);
    expect(await read()).toEqual({ messages: [], truncated: true });
  });

  it('caps one long message', async () => {
    answer([match({ text: 'x'.repeat(10_000) })]);
    expect((await read()).messages[0].text.length).toBeLessThan(4_100);
  });

  it.each([
    ['no list', undefined],
    ['wrong list type', { 0: match() }],
  ])('treats an answer with %s as unavailable, not as empty', async (_kind, matches) => {
    answer(matches);
    await expect(read()).rejects.toMatchObject({ code: 'unavailable' });
  });

  it.each([
    ['37', 37],
    [undefined, undefined],
  ])('reads a 429 with Retry-After %s as one rate-limited call', async (header, retryAfterSeconds) => {
    respond = res => {
      res.statusCode = 429;
      if (header) res.setHeader('retry-after', header);
      res.end(SECRET);
    };
    await expect(read()).rejects.toMatchObject({ code: 'rate_limited', retryAfterSeconds });
    expect(requests).toHaveLength(1);
  });

  it.each([
    [{ ok: false, error: 'token_revoked', note: SECRET }, 'not_connected'],
    [{ ok: false, error: 'no_query', note: SECRET }, 'unavailable'],
  ])('keeps the response body out of the error', async (body, code) => {
    respond = res => res.end(JSON.stringify(body));
    const error = await read().catch((e: Error) => e);
    expect(error).toMatchObject({ code });
    expect(JSON.stringify(error) + String(error)).not.toContain(SECRET);
  });
});
