import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SNSEvent } from 'aws-lambda';

type Stored = { revision: number; event: Record<string, unknown> };

const mocks = vi.hoisted(() => ({
  resource: {
    App: { stage: 'production' },
    SLACK_ALARMS_WEBHOOK_URL: { value: 'https://hooks.example.com/alarms' },
    SLACK_ERROR_REPORTING_WEBHOOK_URL: { value: 'https://hooks.example.com/errors' },
  },
  store: { current: null as Stored | null, down: false },
  fetch: vi.fn(),
  runLogsInsightsQuery: vi.fn(),
  findYoungAccountSpend: vi.fn(),
}));

vi.mock('sst', () => ({ Resource: mocks.resource }));
vi.mock('@bike4mind/server-utils/utils/config', () => ({ Config: { MONGODB_URI: 'mongodb://example/%STAGE%' } }));
vi.mock('@bike4mind/utils', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/utils')>()),
  getSettingsMap: vi.fn(async () => ({})),
}));
vi.mock('@bike4mind/database', () => ({
  connectDB: vi.fn(),
  adminSettingsRepository: {},
  counterLogRepository: { findYoungAccountSpend: mocks.findYoungAccountSpend },
  newAccountSpendEventRepository: {
    load: async () => {
      if (mocks.store.down) throw new Error('database unavailable');
      return structuredClone(mocks.store.current);
    },
    save: async (revision: number | null, event: Record<string, unknown>) => {
      if (mocks.store.down) throw new Error('database unavailable');
      if ((mocks.store.current?.revision ?? null) !== revision) return false;
      mocks.store.current = { revision: (revision ?? 0) + 1, event: structuredClone(event) };
      return true;
    },
  },
}));
vi.mock('./relayDb', () => ({ connectRelayDb: vi.fn(async () => undefined) }));
vi.mock('./alarmSlackMention', () => ({ readAlarmMention: vi.fn(async () => 'here') }));
vi.mock('./dlqTriage', () => ({
  collectDlqTriage: vi.fn(async () => null),
  finishDlqTriageDelivery: vi.fn(),
  canNotifyDlqTriage: vi.fn(),
}));
vi.mock('../utils/logsInsights', async importOriginal => ({
  ...(await importOriginal<typeof import('../utils/logsInsights')>()),
  runLogsInsightsQuery: mocks.runLogsInsightsQuery,
}));

import { handler as creditCheck } from '../cron/youngAccountSpendAlert';
import { handler as relay } from './dlqAlarmToSlack';

const PAGE = 'PRODUCTION ALARM: New accounts are spending a lot on AI';
const WARN = 'Production warning: New accounts are spending more than usual on AI';
const RESOLVED = 'Resolved: New accounts are spending';

const ALARMS = {
  burst: { name: 'llm-spend-young-accounts', period: 300, line: 3 },
  hourlyPage: { name: 'young-account-spend-rate', period: 3600, line: 5 },
  hourlyWarn: { name: 'young-account-spend-rate-warn', period: 3600, line: 2 },
} as const;
type Alarm = keyof typeof ALARMS;

const at = (clock: string, day = 10) => new Date(`2026-03-${String(day).padStart(2, '0')}T${clock}:00.000Z`);

/** Spend by account that Logs Insights returns for any window. */
const spentBy = (usdByAccount: Record<string, number>) =>
  mocks.runLogsInsightsQuery.mockResolvedValue(
    Object.entries(usdByAccount).map(([userId, usd]) => [
      { field: 'userId', value: userId },
      { field: 'model', value: 'model-a' },
      { field: 'spend', value: String(usd) },
      { field: 'calls', value: '4' },
    ])
  );

function change(alarm: Alarm, state: 'ALARM' | 'OK', when: Date, usd: number) {
  const { name, period, line } = ALARMS[alarm];
  const start = new Date(when.getTime() - period * 1000).toISOString();
  const stamp = `${start.slice(8, 10)}/${start.slice(5, 7)}/${start.slice(2, 4)} ${start.slice(11, 19)}`;
  vi.setSystemTime(when);
  const message = JSON.stringify({
    AlarmName: `bike4mind-production-${name}`,
    NewStateValue: state,
    OldStateValue: state === 'ALARM' ? 'OK' : 'ALARM',
    NewStateReason: `Threshold Crossed: 1 datapoint [${usd} (${stamp})] was greater than or equal to the threshold (${line}.0).`,
    StateChangeTime: when.toISOString(),
    Trigger: { Period: period, EvaluationPeriods: 1 },
  });
  return { Records: [{ Sns: { Message: message } }] } as unknown as SNSEvent;
}

const breach = (alarm: Alarm, when: Date, usdByAccount: Record<string, number>) => {
  spentBy(usdByAccount);
  const usd = Object.values(usdByAccount).reduce((sum, value) => sum + value, 0);
  return relay(change(alarm, 'ALARM', when, usd));
};
const clear = (alarm: Alarm, when: Date) => relay(change(alarm, 'OK', when, 0));

const runCreditCheck = (when: Date, creditsByAccount: Record<string, number>) => {
  vi.setSystemTime(when);
  const topSpenders = Object.entries(creditsByAccount).map(([userId, creditsSpent]) => ({
    userId,
    creditsSpent,
    accountCreatedAt: at('00:00', 9),
    stripeCustomerId: null,
    email: null,
    currentCredits: 0,
  }));
  mocks.findYoungAccountSpend.mockResolvedValue({
    totalCredits: topSpenders.reduce((sum, spender) => sum + spender.creditsSpent, 0),
    accountCount: topSpenders.length,
    topSpenders,
  });
  return creditCheck({ time: when.toISOString() });
};

/** The kind of each Slack post so far, in order. */
const posts = () =>
  mocks.fetch.mock.calls.map(([, init]) => {
    const body = init.body as string;
    if (body.includes(PAGE)) return 'page';
    if (body.includes(WARN)) return 'warn';
    if (body.includes(RESOLVED)) return 'resolved';
    return 'other';
  });
const lastPost = () => mocks.fetch.mock.calls.at(-1)![1].body as string;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.stubEnv('LLM_SPEND_LOG_GROUPS', '/example/completions');
  vi.stubGlobal('fetch', mocks.fetch);
  mocks.store.current = null;
  mocks.store.down = false;
  mocks.fetch.mockReset().mockResolvedValue({ ok: true, status: 200, statusText: 'OK' });
  mocks.runLogsInsightsQuery.mockReset().mockResolvedValue([]);
  mocks.findYoungAccountSpend.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('one alert per new-account spending event', () => {
  it('warns once for a slow rise that stays under the page line', async () => {
    await breach('hourlyWarn', at('10:00'), { a: 2.1 });
    await runCreditCheck(at('10:20'), { a: 6000 });
    await clear('hourlyWarn', at('10:50'));
    await breach('hourlyWarn', at('11:05'), { a: 2.2 });
    expect(posts()).toEqual(['warn']);
    expect(lastPost()).toContain('*Top accounts in the window*');
    expect(lastPost()).toContain('`a` 2.10 USD in 4 calls');
  });

  it('warns once and pages once for a rise past the higher line', async () => {
    await breach('hourlyWarn', at('10:00'), { a: 2.1 });
    await breach('hourlyPage', at('10:30'), { a: 5.2 });
    await breach('burst', at('10:40'), { a: 3.4 });
    await runCreditCheck(at('10:50'), { a: 9000 });
    expect(posts()).toEqual(['warn', 'page']);
    expect(lastPost()).toContain('Warned at 10:00 UTC; now at the page line.');
    expect(lastPost()).toContain('<!here>');
  });

  it('pages at once for a fast burst, then folds in the slower signals for the same spending', async () => {
    await breach('burst', at('10:00'), { a: 3.5 });
    expect(posts()).toEqual(['page']);
    await breach('hourlyPage', at('10:01'), { a: 5.5 });
    await breach('hourlyWarn', at('10:02'), { a: 5.5 });
    await runCreditCheck(at('10:45'), { a: 9000 });
    expect(posts()).toEqual(['page']);
  });

  it('posts one page and one warning at most when every signal arrives together', async () => {
    spentBy({ a: 5.5 });
    const events = (['hourlyWarn', 'burst', 'hourlyPage'] as const).map(alarm =>
      change(alarm, 'ALARM', at('10:00'), 5.5)
    );
    const results = await Promise.allSettled(events.map(event => relay(event)));
    // Lambda retries the ones that met an alert still being posted.
    for (const [index, { status }] of results.entries()) if (status === 'rejected') await relay(events[index]);
    expect(posts().filter(kind => kind === 'page')).toHaveLength(1);
    expect(posts().filter(kind => kind === 'warn').length).toBeLessThanOrEqual(1);
  });

  it('warns for a credits-only event, once while it lasts, and says when it is over', async () => {
    await runCreditCheck(at('10:00'), { a: 6000 });
    await runCreditCheck(at('11:00'), { a: 7000 });
    expect(posts()).toEqual(['warn']);
    await runCreditCheck(at('12:00'), { a: 100 });
    await runCreditCheck(at('13:00'), { a: 100 });
    expect(posts()).toEqual(['warn', 'resolved']);
  });

  it('warns when only the number of spending accounts passes its ceiling', async () => {
    await runCreditCheck(at('10:00'), Object.fromEntries(Array.from({ length: 26 }, (_, i) => [`u${i}`, 10])));
    expect(posts()).toEqual(['warn']);
  });

  it('starts over for the same accounts once the first event has been quiet for an hour', async () => {
    await breach('burst', at('10:00'), { a: 3.5 });
    await clear('burst', at('10:06'));
    await breach('burst', at('11:05'), { a: 3.5 });
    expect(posts()).toEqual(['page', 'resolved']);
    await clear('burst', at('11:10'));
    await breach('burst', at('12:11'), { a: 3.5 });
    expect(posts()).toEqual(['page', 'resolved', 'page']);
  });

  it('pages for a later burst even while the hourly warning is still red', async () => {
    await breach('hourlyWarn', at('10:00'), { a: 2.1 });
    await breach('burst', at('10:05'), { a: 3.5 });
    await clear('burst', at('10:10'));
    await breach('burst', at('11:15'), { a: 3.5 });
    expect(posts()).toEqual(['warn', 'page', 'page']);
  });

  it('pages again during an open event when other accounts reach the line on their own', async () => {
    await breach('burst', at('10:00'), { a: 3.5 });
    await clear('burst', at('10:06'));
    await breach('burst', at('10:20'), { a: 2.5, b: 1 });
    expect(posts()).toEqual(['page', 'resolved']);
    await clear('burst', at('10:26'));
    await breach('burst', at('10:40'), { a: 0.5, b: 3.1 });
    expect(posts()).toEqual(['page', 'resolved', 'page']);
    expect(lastPost()).toContain('*More spending*');
  });

  it.each([0.01, 0.4])('pages when an account reported at %s USD later bursts by itself', async usd => {
    await breach('burst', at('10:00'), { a: 3.5, b: usd });
    await clear('burst', at('10:06'));
    await breach('burst', at('10:20'), { b: 40 });
    expect(posts()).toEqual(['page', 'resolved', 'page']);
  });

  it('does not page twice for an account the first page listed beside a much bigger one', async () => {
    await breach('burst', at('10:00'), { a: 100, b: 9 });
    await breach('hourlyPage', at('10:01'), { a: 100, b: 9 });
    expect(posts()).toEqual(['page']);
  });

  it('pages once when more accounts spend than one lookup can list', async () => {
    const farm = Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`u${i}`, 0.02]));
    spentBy(farm);
    await relay(change('burst', 'ALARM', at('10:00'), 12));
    await relay(change('hourlyPage', 'ALARM', at('10:01'), 12));
    await relay(change('hourlyWarn', 'ALARM', at('10:02'), 12));
    expect(posts()).toEqual(['page']);
  });

  it('does not repeat a page moments later because the first could not list its accounts', async () => {
    mocks.runLogsInsightsQuery.mockRejectedValue(new Error('query failed'));
    await relay(change('burst', 'ALARM', at('10:00'), 5.5));
    await breach('hourlyPage', at('10:01'), { a: 5.5 });
    expect(posts()).toEqual(['page']);
    await breach('burst', at('10:20'), { b: 3.5 });
    expect(posts()).toEqual(['page', 'page']);
  });

  it('still posts resolved lines after the OK of an earlier alarm was lost', async () => {
    await breach('hourlyPage', at('10:00'), { a: 5.5 });
    await breach('burst', at('15:00'), { c: 3.5 });
    await clear('burst', at('15:06'));
    expect(posts()).toEqual(['page', 'page', 'resolved']);
  });

  it('compares accounts even for signals minutes apart', async () => {
    await breach('burst', at('10:00'), { a: 3.5 });
    await breach('hourlyPage', at('10:04'), { a: 3.5, b: 20 });
    expect(posts()).toEqual(['page', 'page']);
  });

  it('keeps the page when other accounts add a warning, so the same accounts do not page twice', async () => {
    await breach('burst', at('10:00'), { a: 5.5 });
    await breach('hourlyWarn', at('10:20'), { a: 5.5, b: 2.5 });
    await breach('hourlyPage', at('10:30'), { a: 5.5 });
    expect(posts()).toEqual(['page', 'warn']);
  });

  it('resolves a page that follows an already resolved warning', async () => {
    await breach('hourlyWarn', at('10:00'), { a: 2.1 });
    await clear('hourlyWarn', at('10:30'));
    await breach('burst', at('10:50'), { a: 3.5 });
    await clear('burst', at('10:56'));
    expect(posts()).toEqual(['warn', 'resolved', 'page', 'resolved']);
  });

  it('does not repeat an account-ceiling warning for the same many accounts', async () => {
    const many = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`u${i}`, 1]));
    await runCreditCheck(at('10:00'), { a: 1000, ...many });
    await runCreditCheck(at('11:00'), { a: 1000, ...many });
    expect(posts()).toEqual(['warn']);
  });

  it('warns again when other accounts pass the credit ceiling on their own', async () => {
    await runCreditCheck(at('10:00'), { a: 6000 });
    await runCreditCheck(at('11:00'), { a: 6000, b: 4000 });
    expect(posts()).toEqual(['warn']);
    await runCreditCheck(at('12:00'), { a: 100, b: 5001 });
    expect(posts()).toEqual(['warn', 'warn']);
  });

  it('alerts again when spending never stops, or an OK was lost, for four hours', async () => {
    await breach('hourlyPage', at('10:00'), { a: 5.5 });
    await breach('burst', at('13:30'), { a: 3.5 });
    expect(posts()).toEqual(['page']);
    await breach('burst', at('14:00'), { a: 3.5 });
    expect(posts()).toEqual(['page', 'page']);
  });

  it('posts one resolved line, when the last signal clears', async () => {
    await breach('burst', at('10:00'), { a: 5.5 });
    await breach('hourlyPage', at('10:01'), { a: 5.5 });
    await clear('burst', at('10:06'));
    expect(posts()).toEqual(['page']);
    await clear('hourlyPage', at('11:01'));
    expect(posts()).toEqual(['page', 'resolved']);
  });
});

describe('when something cannot be read or delivered', () => {
  it('posts every signal, with a note, when the event state is unavailable', async () => {
    mocks.store.down = true;
    await breach('burst', at('10:00'), { a: 3.5 });
    await breach('hourlyPage', at('10:01'), { a: 5.5 });
    await runCreditCheck(at('10:45'), { a: 9000 });
    expect(posts()).toEqual(['page', 'page', 'warn']);
    for (const [, init] of mocks.fetch.mock.calls) expect(init.body).toContain('*Event check failed*');
  });

  it('pages when the accounts behind a covered burst cannot be listed', async () => {
    await breach('burst', at('10:00'), { a: 3.5 });
    mocks.runLogsInsightsQuery.mockRejectedValue(new Error('query failed'));
    await relay(change('burst', 'ALARM', at('10:20'), 3.5));
    expect(posts()).toEqual(['page', 'page']);
  });

  it('retries the same alarm after a failed post, and posts it once', async () => {
    mocks.fetch.mockResolvedValueOnce({ ok: false, status: 500, statusText: 'Server Error' });
    await expect(breach('burst', at('10:00'), { a: 3.5 })).rejects.toThrow('Slack webhook failed: 500');
    const redelivery = change('burst', 'ALARM', at('10:00'), 3.5);
    await relay(redelivery);
    await relay(redelivery);
    expect(posts()).toEqual(['page', 'page']);
  });

  it('posts once for concurrent deliveries of one alarm and of one OK', async () => {
    spentBy({ a: 3.5 });
    const alarm = change('burst', 'ALARM', at('10:00'), 3.5);
    const alarms = await Promise.allSettled([relay(alarm), relay(alarm)]);
    expect(alarms.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    await relay(alarm);
    expect(posts()).toEqual(['page']);

    const ok = change('burst', 'OK', at('10:06'), 0);
    await Promise.allSettled([relay(ok), relay(ok)]);
    await relay(ok);
    expect(posts()).toEqual(['page', 'resolved']);
  });

  it('retries a signal that meets an undelivered page, and posts it if that page never arrives', async () => {
    let failPost: (error: Error) => void = () => undefined;
    const slack = new Promise<never>((_, reject) => (failPost = reject));
    mocks.fetch.mockReturnValueOnce(slack);
    const first = breach('burst', at('10:00'), { a: 5.5 });
    await vi.waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(1));
    const second = change('hourlyPage', 'ALARM', at('10:00'), 5.5);
    await expect(relay(second)).rejects.toThrow('still being posted');
    failPost(new Error('socket closed'));
    await expect(first).rejects.toThrow();
    await relay(second);
    expect(posts()).toEqual(['page', 'page']);
  });

  it('posts on a retry after the first delivery was killed mid-post', async () => {
    mocks.fetch.mockReturnValueOnce(new Promise(() => undefined));
    void breach('burst', at('10:00'), { a: 3.5 });
    await vi.waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(1));
    const retry = change('burst', 'ALARM', at('10:00'), 3.5);
    vi.setSystemTime(at('10:01'));
    await expect(relay(retry)).rejects.toThrow('still being posted');
    vi.setSystemTime(at('10:03'));
    await relay(retry);
    expect(posts()).toEqual(['page', 'page']);
  });

  it('retries a resolved line that failed to post', async () => {
    await breach('burst', at('10:00'), { a: 3.5 });
    mocks.fetch.mockResolvedValueOnce({ ok: false, status: 500, statusText: 'Server Error' });
    await expect(clear('burst', at('10:06'))).rejects.toThrow();
    await clear('burst', at('10:06'));
    await clear('burst', at('10:06'));
    expect(posts()).toEqual(['page', 'resolved', 'resolved']);
  });

  it('names the top accounts on a page', async () => {
    await breach('burst', at('10:00'), { a: 3.5 });
    expect(lastPost()).toContain('*Top accounts in the window*');
    expect(lastPost()).toContain('`a` 3.50 USD in 4 calls');
  });

  it('lets another signal alert when the first one failed to post', async () => {
    mocks.fetch.mockResolvedValueOnce({ ok: false, status: 500, statusText: 'Server Error' });
    await expect(breach('burst', at('10:00'), { a: 5.5 })).rejects.toThrow();
    await breach('hourlyPage', at('10:01'), { a: 5.5 });
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
  });

  it('retries the credit warning after a failed post', async () => {
    mocks.fetch.mockResolvedValueOnce({ ok: false, status: 500, statusText: 'Server Error' });
    await expect(runCreditCheck(at('10:00'), { a: 6000 })).rejects.toThrow('Slack webhook failed: 500');
    expect(await runCreditCheck(at('10:00'), { a: 6000 })).toMatchObject({ status: 'alerted' });
  });
});
