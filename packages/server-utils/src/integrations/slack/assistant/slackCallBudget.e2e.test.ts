import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import mongoose from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Cache, cacheRepository } from '@bike4mind/database/models/infra/ops/CacheModel';
import { SlackAssistantError } from '@bike4mind/common/slack/assistantTools';
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../../../../database/src/__test__/createMongoServer';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

vi.mock('./slackUserLink', () => ({
  loadSlackUserLink: async () => ({
    status: 'connected',
    workspaceName: 'Acme',
    encryptedUserToken: 'xoxp-test',
    installation: { slackAppId: 'A1', slackTeamId: 'T1' },
  }),
}));
vi.mock('../../../security/tokenEncryption', () => ({ decryptToken: (value: string) => value }));

const { createSlackAssistantBudgets, createSlackCallBudget } = await import('./slackCallBudget');
const { readRecentSlackMessages } = await import('./recentMessages');

const MINUTE = 60_000;
const START = Date.parse('2026-01-15T12:00:00.000Z');
const PACKAGE_ROOT = path.resolve(import.meta.dirname, '../../../..');
const SECRET = 'the-private-words';

let server: Awaited<ReturnType<typeof createMongoServer>>;

beforeAll(async () => {
  server = await createMongoServer();
  await mongoose.connect(server.getUri());
});
afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});
beforeEach(async () => {
  await Cache.deleteMany({});
  await Cache.syncIndexes();
});

/** The most calls that fall in any rolling minute. */
function busiestMinute(times: number[]): number {
  const sorted = [...times].sort((a, b) => a - b);
  return Math.max(0, ...sorted.map((start, i) => sorted.slice(i).filter(t => t < start + MINUTE).length));
}

/** A small deterministic generator, so a failing run can be repeated. */
function seededRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return state / 2_147_483_648;
  };
}

describe('the shared Slack call budget', () => {
  it('is one budget for two separate processes', async () => {
    const script = `
      import mongoose from 'mongoose';
      import { cacheRepository } from '@bike4mind/database/models/infra/ops/CacheModel';
      await mongoose.connect(process.env.TEST_MONGO_URI);
      const taken = await Promise.all(Array.from({ length: 40 }, (_, i) =>
        cacheRepository.takeFromCallBudget('slack-call-budget:A1:T1:search', {
          lane: i % 2 ? 'assistant' : 'background', limit: 12, laneLimit: i % 2 ? 12 : 5, windowMs: 60000,
        }).then(r => (r.granted ? (i % 2 ? 'assistant' : 'background') : null))));
      process.stdout.write(JSON.stringify(taken.filter(Boolean)));
      await mongoose.disconnect();
    `;
    const run = async () => {
      const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], {
        cwd: PACKAGE_ROOT,
        env: { ...process.env, TEST_MONGO_URI: server.getUri() },
      });
      return JSON.parse(stdout.trim().split('\n').at(-1) ?? '[]') as string[];
    };
    const granted = (await Promise.all([run(), run()])).flat();
    expect(granted).toHaveLength(12);
    expect(granted.filter(lane => lane === 'background').length).toBeLessThanOrEqual(5);
    // A third process, this one, finds the same budget used up.
    const budget = createSlackCallBudget({ slackAppId: 'A1', slackTeamId: 'T1' });
    expect(await budget.take('assistant')).toMatchObject({ granted: false, paused: false });
    const other = createSlackCallBudget({ slackAppId: 'A1', slackTeamId: 'T2' });
    expect(await other.take('assistant')).toEqual({ granted: true });
  });

  it('keeps a pause and a count per read method, seen by every process', async () => {
    // Separate budget objects share nothing but the store, as separate processes do.
    const budgets = (now: number, appHome: 'own' | 'other' = 'own', slackTeamId = 'T1') =>
      createSlackAssistantBudgets(
        { slackAppId: 'A1', slackTeamId, appHome },
        { clock: () => new Date(now), random: () => 0 }
      );
    await budgets(START).history.recordRateLimit(30);
    expect(await budgets(START + 29_000).history.take('assistant')).toMatchObject({ granted: false, paused: true });
    expect(await budgets(START + 29_000).replies.take('assistant')).toEqual({ granted: true });
    expect(await budgets(START + 29_000).search.take('assistant')).toEqual({ granted: true });
    expect(await budgets(START + 31_000).history.take('assistant')).toEqual({ granted: true });

    expect(await budgets(START, 'other', 'T2').replies.take('assistant')).toEqual({ granted: true });
    expect(await budgets(START + 64_000, 'other', 'T2').replies.take('assistant')).toMatchObject({
      granted: false,
      paused: false,
    });
    expect(await budgets(START + 64_000, 'other', 'T2').history.take('assistant')).toEqual({ granted: true });
    expect(await budgets(START + 66_000, 'other', 'T2').replies.take('assistant')).toEqual({ granted: true });
  });

  it('stores ids and times only', async () => {
    const now = new Date(START);
    const text = { ts: '1.0', channelId: 'C1', channelName: SECRET, isPrivate: false, userId: 'U1', text: SECRET };
    const result = await readRecentSlackMessages(
      { userId: 'u1', authOrigin: 'session', lookbackHours: 1 },
      {
        store: cacheRepository,
        clock: () => now,
        random: Math.random,
        search: async () => ({ messages: [text], truncated: false }),
      }
    );
    expect(result).toMatchObject({ status: 'ok', messages: [text] });
    const rows = await Cache.find({}).lean();
    expect(rows).toHaveLength(2);
    expect(JSON.stringify(rows)).not.toMatch(/the-private-words|xoxp|Acme/);
  });

  it('keeps 50 people watching for an hour under the cap while people use the assistant', async () => {
    const random = seededRandom(7);
    const jitter = (ms: number) => random() * ms;
    let now = START;
    const clock = () => new Date(now);
    const calls: { at: number; lane: 'assistant' | 'background' }[] = [];
    const refreshes = new Map<string, number[]>();
    const statuses = new Set<string>();
    let assistantRefused = 0;
    let limitsLeft = 1;
    let pausedUntil = 0;

    const budget = createSlackCallBudget({ slackAppId: 'A1', slackTeamId: 'T1' }, { clock, random });
    const watch = async (userId: string) => {
      const result = await readRecentSlackMessages(
        { userId, authOrigin: 'session', lookbackHours: 1 },
        {
          store: cacheRepository,
          clock,
          random,
          search: async () => {
            calls.push({ at: now, lane: 'background' });
            expect(now).toBeGreaterThanOrEqual(pausedUntil);
            // Once, half an hour in, Slack says rate limited.
            if (now > START + 30 * MINUTE && limitsLeft-- > 0) {
              pausedUntil = now + 45_000;
              throw new SlackAssistantError('rate_limited', { retryAfterSeconds: 45 });
            }
            refreshes.set(userId, [...(refreshes.get(userId) ?? []), now]);
            return { messages: [], truncated: false };
          },
        }
      );
      statuses.add(result.status);
      if (!('nextRefreshAt' in result)) throw new Error('expected a next refresh time');
      const next = Date.parse(result.nextRefreshAt);
      expect(next).toBeGreaterThan(now);
      return next + jitter(5_000);
    };
    const ask = async (at: number) => {
      const grant = await budget.take('assistant');
      if (grant.granted) calls.push({ at: now, lane: 'assistant' });
      else if (now >= pausedUntil + 10_000) assistantRefused++;
      return at + MINUTE;
    };

    // Everybody opens the view in the same two seconds; seven questions a minute arrive as one burst.
    const events = [
      ...Array.from({ length: 50 }, (_, i) => ({ at: START + jitter(2_000), run: () => watch(`person-${i}`) })),
      ...Array.from({ length: 7 }, (_, i) => {
        const event = { at: START + 1_000 + i, run: () => ask(event.at) };
        return event;
      }),
    ];
    for (;;) {
      const event = events.reduce((a, b) => (b.at < a.at ? b : a));
      if (event.at > START + 60 * MINUTE) break;
      now = event.at;
      event.at = await event.run();
    }

    expect(busiestMinute(calls.map(c => c.at))).toBeLessThanOrEqual(12);
    expect(busiestMinute(calls.filter(c => c.lane === 'background').map(c => c.at))).toBeLessThanOrEqual(5);
    expect(assistantRefused).toBe(0);
    expect(calls.filter(c => c.lane === 'assistant').length).toBeGreaterThanOrEqual(7 * 58);
    expect(statuses).toEqual(new Set(['ok', 'wait']));
    expect(limitsLeft).toBeLessThanOrEqual(0);

    // Nobody is left out, nobody refreshes faster than two minutes, and the wait stretches for all.
    expect(refreshes.size).toBe(50);
    const gaps = [...refreshes.values()].flatMap(times => times.slice(1).map((t, i) => t - times[i]));
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(2 * MINUTE);
    expect(Math.max(...gaps)).toBeLessThan(20 * MINUTE);
    const firstSeen = [...refreshes.values()].map(times => times[0] - START);
    expect(Math.max(...firstSeen)).toBeLessThan(15 * MINUTE);
  });

  it('lets a newcomer in quickly while the timetable is full', async () => {
    let now = START;
    const read = async (userId: string) => {
      const result = await readRecentSlackMessages(
        { userId, authOrigin: 'session', lookbackHours: 1 },
        {
          store: cacheRepository,
          clock: () => new Date(now),
          random: () => 0,
          search: async () => ({ messages: [], truncated: false }),
        }
      );
      return result as { status: string; nextRefreshAt: string };
    };
    const nextAt = new Map<string, number>();
    for (let i = 0; i < 30; i++) nextAt.set(`person-${i}`, START);
    const runUntil = async (end: number, stopAfter?: string) => {
      for (;;) {
        const [id, at] = [...nextAt].reduce((a, b) => (b[1] < a[1] ? b : a));
        if (at > end) return;
        now = Math.max(now, at);
        const result = await read(id);
        nextAt.set(id, Date.parse(result.nextRefreshAt));
        if (id === stopAfter && result.status === 'ok') return;
      }
    };
    await runUntil(START + 20 * MINUTE);
    const arrived = now;
    nextAt.set('newcomer', now);
    await runUntil(START + 40 * MINUTE, 'newcomer');
    expect(now - arrived).toBeLessThanOrEqual(2 * MINUTE);
  });
});
