import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SNSEvent } from 'aws-lambda';

type Stored = { revision: number; event: Record<string, unknown> };

const mocks = vi.hoisted(() => ({
  resource: {
    App: { name: 'bike4mind', stage: 'production' },
    SLACK_ALARMS_WEBHOOK_URL: { value: 'https://hooks.example.com/alarms' },
    SLACK_ERROR_REPORTING_WEBHOOK_URL: { value: 'https://hooks.example.com/errors' },
  },
  store: { current: null as Stored | null, down: false, readOnly: false },
  fetch: vi.fn(),
  runLogsInsightsQuery: vi.fn(),
  findYoungAccountSpend: vi.fn(),
  describeAlarms: vi.fn(),
}));

vi.mock('sst', () => ({ Resource: mocks.resource }));
vi.mock('@aws-sdk/client-cloudwatch', async importOriginal => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-cloudwatch')>()),
  CloudWatchClient: class {
    send = mocks.describeAlarms;
  },
}));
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
      if (mocks.store.down || mocks.store.readOnly) throw new Error('database unavailable');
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
const PAGE_RESOLVED = 'Resolved: New accounts are spending a lot on AI';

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
    Region: 'us-east-1',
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

/** The stored event is over: every signal is clear and no post is pending. */
const expectClosed = () => {
  const { signals, pending } = mocks.store.current!.event as {
    signals: Record<string, { state: string }>;
    pending: object;
  };
  expect(Object.values(signals).map(({ state }) => state)).not.toContain('red');
  expect(pending).toEqual({});
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.stubEnv('LLM_SPEND_LOG_GROUPS', '/example/completions');
  vi.stubGlobal('fetch', mocks.fetch);
  mocks.store.current = null;
  mocks.store.down = false;
  mocks.store.readOnly = false;
  mocks.describeAlarms.mockReset().mockResolvedValue({ MetricAlarms: [] });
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

  it('warns for a credits-only event, once while it lasts, and closes it without a post', async () => {
    await runCreditCheck(at('10:00'), { a: 6000 });
    await runCreditCheck(at('11:00'), { a: 7000 });
    expect(posts()).toEqual(['warn']);
    await runCreditCheck(at('12:00'), { a: 100 });
    expectClosed();
    await runCreditCheck(at('13:00'), { a: 100 });
    expect(posts()).toEqual(['warn']);
  });

  it('closes a warning-only event without a post when its alarm recovers', async () => {
    await breach('hourlyWarn', at('10:00'), { a: 2.1 });
    await clear('hourlyWarn', at('10:50'));
    expect(posts()).toEqual(['warn']);
    expectClosed();
  });

  it('posts the recovery of an event that paged when the warning alarm clears last', async () => {
    await breach('burst', at('10:00'), { a: 5.5 });
    await breach('hourlyWarn', at('10:01'), { a: 5.5 });
    await clear('burst', at('10:06'));
    expect(posts()).toEqual(['page']);
    await clear('hourlyWarn', at('11:01'));
    expect(posts()).toEqual(['page', 'resolved']);
    expect(lastPost()).toContain(PAGE_RESOLVED);
    expect(lastPost()).toContain('alarmsV2:alarm/bike4mind-production-young-account-spend-rate-warn|');
    expectClosed();
  });

  it('posts the recovery of an event that paged when the credit check clears last', async () => {
    await breach('burst', at('10:00'), { a: 5.5 });
    await runCreditCheck(at('10:30'), { a: 6000 });
    await clear('burst', at('10:36'));
    expect(posts()).toEqual(['page']);
    await runCreditCheck(at('11:30'), { a: 100 });
    expect(posts()).toEqual(['page', 'resolved']);
    expect(lastPost()).toContain(PAGE_RESOLVED);
  });

  it.each([
    ['the page alarm', 'hourlyWarn', 'hourlyPage'],
    ['the warning alarm', 'hourlyPage', 'hourlyWarn'],
  ] as const)('posts the recovery when a page outlives its event and %s clears last', async (_label, first, last) => {
    await breach('hourlyPage', at('10:00'), { a: 5.5 });
    await breach('hourlyWarn', at('14:01'), { b: 2.1 });
    expect(posts()).toEqual(['page', 'warn']);
    await clear(first, at('14:30'));
    expect(posts()).toEqual(['page', 'warn']);
    await clear(last, at('14:40'));
    expect(posts()).toEqual(['page', 'warn', 'resolved']);
  });

  it('holds the recovery while the page alarm is still red past the event cap', async () => {
    await breach('burst', at('10:00'), { a: 5.5 });
    await breach('hourlyPage', at('10:01'), { a: 5.5 });
    await clear('burst', at('10:05'));
    for (const hour of [10, 11, 12, 13, 14]) await runCreditCheck(at(`${hour}:30`), { a: 6000 });
    await runCreditCheck(at('15:30'), { a: 100 });
    expect(posts()).toEqual(['page', 'warn']);
    await clear('hourlyPage', at('17:00'));
    expect(posts()).toEqual(['page', 'warn', 'resolved']);
    expect(lastPost()).toContain(PAGE_RESOLVED);
  });

  it('resolves a carried page once when its OK predates the warning rollover', async () => {
    await breach('hourlyPage', at('10:00'), { a: 5.5 });
    await breach('hourlyWarn', at('14:02'), { b: 2.1 });
    await clear('hourlyWarn', at('14:50'));
    expect(posts()).toEqual(['page', 'warn']);
    await clear('hourlyPage', at('14:01'));
    await clear('hourlyPage', at('14:01'));
    expect(posts()).toEqual(['page', 'warn', 'resolved']);
    expect(lastPost()).toContain('back to normal at 14:50 UTC');
    expectClosed();
  });

  it('keeps a newer page open on redelivery of an old OK for the same alarm', async () => {
    await breach('burst', at('10:00'), { a: 3.5 });
    await clear('burst', at('10:05'));
    await breach('burst', at('10:10'), { b: 3.5 });
    await clear('burst', at('10:05'));
    expect(posts()).toEqual(['page', 'resolved', 'page']);
    await clear('burst', at('10:15'));
    expect(posts()).toEqual(['page', 'resolved', 'page', 'resolved']);
  });

  it('posts no recovery for a warning-only event that follows a resolved page', async () => {
    await breach('burst', at('10:00'), { a: 3.5 });
    await clear('burst', at('10:06'));
    await breach('hourlyWarn', at('11:30'), { b: 2.1 });
    await clear('hourlyWarn', at('12:20'));
    expect(posts()).toEqual(['page', 'resolved', 'warn']);
  });

  it('posts no recovery for a warning that follows a resolved page in the same event', async () => {
    await breach('burst', at('10:00'), { a: 5.5 });
    await breach('hourlyWarn', at('10:01'), { a: 5.5 });
    await clear('burst', at('10:06'));
    await clear('hourlyWarn', at('11:01'));
    await breach('hourlyWarn', at('11:30'), { b: 2.1 });
    await clear('hourlyWarn', at('12:30'));
    expect(posts()).toEqual(['page', 'resolved', 'warn']);
    expectClosed();
  });

  it('posts one recovery when another account warns while it is being posted', async () => {
    await breach('burst', at('10:00'), { a: 5.5 });
    mocks.fetch.mockImplementationOnce(async () => {
      await breach('hourlyWarn', at('10:06'), { b: 2.1 });
      return { ok: true, status: 200, statusText: 'OK' };
    });
    await clear('burst', at('10:06'));
    await clear('hourlyWarn', at('11:06'));
    expect(posts()).toEqual(['page', 'resolved', 'warn']);
  });

  it('settles an in-flight recovery when a warning opens the next event', async () => {
    await breach('burst', at('10:00'), { a: 5.5 });
    mocks.fetch.mockImplementationOnce(async () => {
      await breach('hourlyWarn', at('14:01'), { b: 2.1 });
      return { ok: true, status: 200, statusText: 'OK' };
    });
    await clear('burst', at('14:00'));
    await clear('hourlyWarn', at('14:50'));
    expect(posts()).toEqual(['page', 'resolved', 'warn']);
    expectClosed();
  });

  it('resolves a second page in an event whose first page was resolved', async () => {
    await breach('burst', at('10:00'), { a: 5.5 });
    await clear('burst', at('10:06'));
    await breach('burst', at('10:40'), { b: 5.5 });
    await clear('burst', at('10:46'));
    expect(posts()).toEqual(['page', 'resolved', 'page', 'resolved']);
  });

  it('resolves a page raised while an earlier recovery is being posted', async () => {
    await breach('burst', at('10:00'), { a: 5.5 });
    mocks.fetch.mockImplementationOnce(async () => {
      await breach('hourlyPage', at('10:06'), { b: 5.5 });
      return { ok: true, status: 200, statusText: 'OK' };
    });
    await clear('burst', at('10:06'));
    await clear('hourlyPage', at('11:06'));
    expect(posts()).toEqual(['page', 'resolved', 'page', 'resolved']);
  });

  describe('when a warning outlasts the event that paged', () => {
    /** The page alarm clears early, and the credit check stays over its line until `last`. */
    const pageThenCreditsUntil = async (last: number) => {
      await breach('burst', at('10:00'), { a: 5.5 });
      await runCreditCheck(at('10:05'), { a: 6000 });
      await clear('burst', at('10:06'));
      for (let hour = 11; hour <= last; hour++) await runCreditCheck(at(`${hour}:05`), { a: 6000 });
    };

    it('posts the recovery of the page once, when the warning clears', async () => {
      await pageThenCreditsUntil(14);
      expect(posts()).toEqual(['page', 'warn']);
      await runCreditCheck(at('15:05'), { a: 100 });
      expect(posts()).toEqual(['page', 'warn', 'resolved']);
      expect(lastPost()).toContain(PAGE_RESOLVED);
      expectClosed();

      await breach('hourlyWarn', at('15:30'), { b: 2.1 });
      await clear('hourlyWarn', at('16:20'));
      await breach('hourlyWarn', at('20:00'), { b: 2.1 });
      await clear('hourlyWarn', at('20:50'));
      expect(posts()).toEqual(['page', 'warn', 'resolved', 'warn', 'warn']);
    });

    it('posts it after a second event ran out too', async () => {
      await pageThenCreditsUntil(18);
      expect(posts()).toEqual(['page', 'warn', 'warn']);
      await runCreditCheck(at('19:05'), { a: 100 });
      expect(posts()).toEqual(['page', 'warn', 'warn', 'resolved']);
      expect(lastPost()).toContain(PAGE_RESOLVED);
    });

    it('posts it when the warning of the new event never arrived', async () => {
      await pageThenCreditsUntil(13);
      mocks.fetch.mockResolvedValueOnce({ ok: false, status: 500, statusText: 'Server Error' });
      await expect(runCreditCheck(at('14:05'), { a: 6000 })).rejects.toThrow('Slack webhook failed: 500');
      await runCreditCheck(at('15:05'), { a: 100 });
      expect(lastPost()).toContain(PAGE_RESOLVED);
    });
  });

  it('warns again for a later event after one that closed without a post', async () => {
    await breach('hourlyWarn', at('10:00'), { a: 2.1 });
    await clear('hourlyWarn', at('10:50'));
    await breach('hourlyWarn', at('12:00'), { a: 2.1 });
    expect(posts()).toEqual(['warn', 'warn']);
    await clear('hourlyWarn', at('12:50'));
    expect(posts()).toEqual(['warn', 'warn']);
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

  it('resolves a page that follows an already closed warning', async () => {
    await breach('hourlyWarn', at('10:00'), { a: 2.1 });
    await clear('hourlyWarn', at('10:30'));
    await breach('burst', at('10:50'), { a: 3.5 });
    await clear('burst', at('10:56'));
    expect(posts()).toEqual(['warn', 'page', 'resolved']);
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

  it('does not promote a warning recovery without a persisted event', async () => {
    await clear('hourlyWarn', at('10:00'));
    expect(posts()).toEqual([]);
  });

  it('still posts a page alarm recovery without a persisted event', async () => {
    await clear('hourlyPage', at('10:00'));
    expect(posts()).toEqual(['resolved']);
  });

  it('retries a warning recovery when its event cannot be read', async () => {
    await breach('burst', at('10:00'), { a: 5.5 });
    await breach('hourlyWarn', at('10:01'), { a: 5.5 });
    await clear('burst', at('10:06'));
    mocks.store.down = true;
    await expect(clear('hourlyWarn', at('11:01'))).rejects.toThrow('database unavailable');
    expect(posts()).toEqual(['page']);
    mocks.store.down = false;
    await clear('hourlyWarn', at('11:01'));
    await clear('hourlyWarn', at('11:01'));
    expect(posts()).toEqual(['page', 'resolved']);
  });

  it('does not resolve while its page is still being delivered', async () => {
    let finishPage: () => void = () => undefined;
    mocks.fetch.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          finishPage = () => resolve({ ok: true, status: 200, statusText: 'OK' });
        })
    );
    const page = breach('burst', at('10:00'), { a: 3.5 });
    await vi.waitFor(() => expect(posts()).toEqual(['page']));
    await expect(clear('burst', new Date('2026-03-10T10:00:30.000Z'))).rejects.toThrow('still being posted');
    expect(posts()).toEqual(['page']);
    finishPage();
    await page;
    await clear('burst', new Date('2026-03-10T10:00:30.000Z'));
    expect(posts()).toEqual(['page', 'resolved']);
  });

  it('does not resolve a failed page when a warning also posted', async () => {
    await breach('hourlyWarn', at('10:00'), { a: 2.1 });
    mocks.fetch.mockResolvedValueOnce({ ok: false, status: 500, statusText: 'Server Error' });
    await expect(breach('burst', at('10:01'), { a: 3.5 })).rejects.toThrow('Slack webhook failed: 500');
    await clear('burst', at('10:06'));
    await clear('hourlyWarn', at('11:00'));
    expect(posts()).toEqual(['warn', 'page']);
    expectClosed();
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

  it('resolves a page that was sent but could not be recorded', async () => {
    await runCreditCheck(at('10:00'), { a: 6000 });
    mocks.fetch.mockImplementationOnce(async () => {
      mocks.store.readOnly = true;
      return { ok: true, status: 200, statusText: 'OK' };
    });
    await runCreditCheck(at('11:00'), { a: 31000 });
    mocks.store.readOnly = false;
    expect(posts()).toEqual(['warn', 'page']);
    await runCreditCheck(at('12:00'), { a: 100 });
    expect(posts()).toEqual(['warn', 'page', 'resolved']);
  });

  it('posts no recovery for a page that never reached Slack', async () => {
    mocks.fetch.mockResolvedValueOnce({ ok: false, status: 500, statusText: 'Server Error' });
    await expect(breach('burst', at('10:00'), { a: 5.5 })).rejects.toThrow('Slack webhook failed: 500');
    await clear('burst', at('10:06'));
    // The one entry is the failed attempt.
    expect(posts()).toEqual(['page']);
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

describe('repeat page for an account an alert already reported', () => {
  type Spend = { userId: string; when: Date; usd: number };

  /** Log lines that every lookup sums over its own window. */
  const spendLog = (...lines: Spend[]) =>
    mocks.runLogsInsightsQuery.mockImplementation(async ({ window }: { window: { start: Date; end: Date } }) => {
      const totals = new Map<string, number>();
      for (const { userId, when, usd } of lines) {
        if (when > window.start && when <= window.end) totals.set(userId, (totals.get(userId) ?? 0) + usd);
      }
      return [...totals].map(([userId, usd]) => [
        { field: 'userId', value: userId },
        { field: 'model', value: 'model-a' },
        { field: 'spend', value: String(usd) },
        { field: 'calls', value: '4' },
      ]);
    });
  const spend = (userId: string, clock: string, usd: number): Spend => ({ userId, when: at(clock), usd });

  /** The scheduled recheck, with these alarms red. No SNS message arrives between two of them. */
  const recheck = (when: Date, ...red: Alarm[]) => {
    vi.setSystemTime(when);
    mocks.describeAlarms.mockResolvedValue({
      MetricAlarms: (Object.keys(ALARMS) as Alarm[]).map(alarm => ({
        AlarmName: `bike4mind-production-${ALARMS[alarm].name}`,
        StateValue: red.includes(alarm) ? 'ALARM' : 'OK',
        Threshold: ALARMS[alarm].line,
      })),
    });
    return relay({ recheck: 'new-account-spend' });
  };
  const alarm = (name: Alarm, clock: string, usd: number) => relay(change(name, 'ALARM', at(clock), usd));

  it('pages at 5 times the reported hour while the alarm stays red, not just under it', async () => {
    spendLog(spend('a', '09:50', 6), spend('a', '10:10', 23.9), spend('a', '10:20', 0.1));
    await alarm('hourlyPage', '10:00', 6);
    await recheck(at('10:15'), 'hourlyPage');
    expect(posts()).toEqual(['page']);
    await recheck(at('10:20'), 'hourlyPage');
    expect(posts()).toEqual(['page', 'page']);
    expect(lastPost()).toContain('*Repeat page*');
    expect(lastPost()).toContain('`a` 6.00 USD then, 30.00 USD now, each over one hour');
    expect(lastPost()).toContain('<!here>');
  });

  it('needs another 5 times after a repeat', async () => {
    spendLog(spend('a', '09:50', 6), spend('a', '10:10', 26), spend('a', '10:30', 120), spend('a', '10:40', 10));
    await alarm('hourlyPage', '10:00', 6);
    await recheck(at('10:15'), 'hourlyPage');
    await recheck(at('10:20'), 'hourlyPage');
    await recheck(at('10:35'), 'hourlyPage');
    expect(posts()).toEqual(['page', 'page']);
    await recheck(at('10:40'), 'hourlyPage');
    await recheck(at('10:45'), 'hourlyPage');
    expect(posts()).toEqual(['page', 'page', 'page']);
    expect(lastPost()).toContain('`a` 32.00 USD then, 162.00 USD now');
  });

  it('does not take the hour around a 5-minute burst for growth', async () => {
    spendLog(spend('a', '09:30', 20), spend('a', '09:58', 3.5));
    await alarm('burst', '10:00', 3.5);
    await recheck(at('10:05'), 'burst', 'hourlyWarn');
    await alarm('hourlyPage', '10:06', 23.5);
    await recheck(at('10:10'), 'burst', 'hourlyPage', 'hourlyWarn');
    expect(posts()).toEqual(['page']);
  });

  it('pages when the spending behind a burst goes on until the hour is 5 times what it was', async () => {
    spendLog(...['09:58', '10:03', '10:08', '10:13', '10:18'].map(clock => spend('a', clock, 3.5)));
    await alarm('burst', '10:00', 3.5);
    await recheck(at('10:15'), 'burst', 'hourlyPage');
    expect(posts()).toEqual(['page']);
    await recheck(at('10:20'), 'burst', 'hourlyPage');
    expect(posts()).toEqual(['page', 'page']);
  });

  it('compares a credit warning with the same hour in USD, never with its credits', async () => {
    spendLog(spend('a', '09:50', 1.5), spend('a', '10:10', 5.9), spend('a', '10:20', 0.2));
    await runCreditCheck(at('10:00'), { a: 6000 });
    await recheck(at('10:15'), 'hourlyWarn');
    expect(posts()).toEqual(['warn']);
    await recheck(at('10:20'), 'hourlyWarn');
    expect(posts()).toEqual(['warn', 'page']);
    expect(lastPost()).toContain('`a` 1.50 USD then, 7.60 USD now');
    // The credits of the same growth are not a second one.
    await runCreditCheck(at('11:00'), { a: 31_000 });
    expect(posts()).toEqual(['warn', 'page']);
  });

  it('pages, not warns, when only a warning came before and only the warning alarm is red', async () => {
    spendLog(spend('a', '09:50', 2.1), spend('a', '10:10', 10));
    await alarm('hourlyWarn', '10:00', 2.1);
    await recheck(at('10:15'), 'hourlyWarn');
    expect(posts()).toEqual(['warn', 'page']);
    // The page line crossed by the same spending is part of that page.
    await alarm('hourlyPage', '10:16', 12.1);
    expect(posts()).toEqual(['warn', 'page']);
    await clear('hourlyWarn', at('11:15'));
    await clear('hourlyPage', at('11:15'));
    expect(posts()).toEqual(['warn', 'page', 'resolved']);
  });

  it('pages from the credit check at 5 times the reported credits', async () => {
    await runCreditCheck(at('10:00'), { a: 6000 });
    await runCreditCheck(at('11:00'), { a: 29_999 });
    expect(posts()).toEqual(['warn']);
    expect(await runCreditCheck(at('12:00'), { a: 30_000 })).toMatchObject({ status: 'alerted' });
    expect(posts()).toEqual(['warn', 'page']);
    expect(lastPost()).toContain('`a` 6,000 credits then, 30,000 credits now');
    expect(lastPost()).toContain('<!here>');
    await runCreditCheck(at('12:00'), { a: 30_000 });
    await runCreditCheck(at('13:00'), { a: 60_000 });
    expect(posts()).toEqual(['warn', 'page']);
  });

  it('pages when a warning alarm turns red again at 5 times what it reported', async () => {
    await breach('hourlyWarn', at('10:00'), { a: 2.1 });
    await clear('hourlyWarn', at('10:50'));
    await breach('hourlyWarn', at('11:05'), { a: 10.5 });
    expect(posts()).toEqual(['warn', 'page']);
    expect(lastPost()).toContain('`a` 2.10 USD then, 10.50 USD now, each over one hour');
    await clear('hourlyWarn', at('12:05'));
    expect(posts()).toEqual(['warn', 'page', 'resolved']);
    expect(lastPost()).toContain(PAGE_RESOLVED);
  });

  it('ignores a small account until it reaches the page line by itself', async () => {
    spendLog(spend('a', '09:50', 6), spend('b', '09:50', 0.02), spend('b', '10:10', 1), spend('b', '10:20', 4));
    await alarm('hourlyPage', '10:00', 6.02);
    await recheck(at('10:15'), 'hourlyPage');
    expect(posts()).toEqual(['page']);
    await recheck(at('10:20'), 'hourlyPage');
    expect(posts()).toEqual(['page', 'page']);
  });

  it('still sees growth when the alarm has been red for longer than an event lasts', async () => {
    spendLog(spend('a', '09:50', 6), spend('a', '15:58', 40));
    await alarm('hourlyPage', '10:00', 6);
    await recheck(at('16:00'), 'hourlyPage');
    expect(posts()).toEqual(['page', 'page']);
    // The page opened a new event, which covers the burst alarm for the same spending.
    await alarm('burst', '16:01', 40);
    expect(posts()).toEqual(['page', 'page']);
  });

  it('does nothing while no alarm is red, or for an event that is over', async () => {
    spendLog(spend('a', '09:50', 6), spend('a', '10:10', 60), spend('a', '15:50', 60));
    await alarm('hourlyPage', '10:00', 6);
    await recheck(at('10:15'));
    await clear('hourlyPage', at('11:15'));
    await recheck(at('16:00'), 'hourlyPage');
    expect(posts()).toEqual(['page', 'resolved']);
  });

  it('posts one page for two checks at once', async () => {
    spendLog(spend('a', '09:50', 6), spend('a', '10:10', 60));
    await alarm('hourlyPage', '10:00', 6);
    await Promise.all([recheck(at('10:15'), 'hourlyPage'), recheck(at('10:15'), 'hourlyPage')]);
    await recheck(at('10:20'), 'hourlyPage');
    expect(posts()).toEqual(['page', 'page']);
  });

  it('posts one page when a recheck and an alarm see the same growth at once', async () => {
    spendLog(spend('a', '09:50', 2.1), spend('a', '10:10', 20));
    await alarm('hourlyWarn', '10:00', 2.1);
    const page = change('hourlyPage', 'ALARM', at('10:15'), 22.1);
    const [, relayed] = await Promise.allSettled([recheck(at('10:15'), 'hourlyWarn', 'hourlyPage'), relay(page)]);
    if (relayed.status === 'rejected') await relay(page);
    await recheck(at('10:20'), 'hourlyWarn', 'hourlyPage');
    expect(posts()).toEqual(['warn', 'page']);
  });

  it.each(['down', 'readOnly'] as const)(
    'fails without posting while the state is %s, then pages once',
    async outage => {
      spendLog(spend('a', '09:50', 6), spend('a', '10:10', 60));
      await alarm('hourlyPage', '10:00', 6);
      mocks.store[outage] = true;
      for (const clock of ['10:15', '10:20', '10:25']) {
        await expect(recheck(at(clock), 'hourlyPage')).rejects.toThrow('database unavailable');
      }
      expect(posts()).toEqual(['page']);
      mocks.store[outage] = false;
      await recheck(at('10:30'), 'hourlyPage');
      await recheck(at('10:35'), 'hourlyPage');
      expect(posts()).toEqual(['page', 'page']);
    }
  );

  it('pages on the retry after a repeat failed to post', async () => {
    spendLog(spend('a', '09:50', 6), spend('a', '10:10', 60));
    await alarm('hourlyPage', '10:00', 6);
    mocks.fetch.mockResolvedValueOnce({ ok: false, status: 500, statusText: 'Server Error' });
    await expect(recheck(at('10:15'), 'hourlyPage')).rejects.toThrow('Slack webhook failed: 500');
    await recheck(at('10:16'), 'hourlyPage');
    await recheck(at('10:20'), 'hourlyPage');
    expect(posts()).toEqual(['page', 'page', 'page']);
  });

  it('compares a burst with the last 5-minute report, not with a bigger hourly one', async () => {
    await breach('hourlyWarn', at('10:00'), { a: 4.9 });
    await breach('burst', at('10:05'), { a: 3 });
    await clear('burst', at('10:12'));
    await breach('burst', at('10:20'), { a: 14.9 });
    expect(posts()).toEqual(['warn', 'page']);
    await clear('burst', at('10:27'));
    await breach('burst', at('10:35'), { a: 15 });
    expect(posts()).toEqual(['warn', 'page', 'page']);
    expect(lastPost()).toContain('`a` 3.00 USD then, 15.00 USD now, each over 5 minutes');
  });

  it('compares credits with the credits of the hour a later USD alert reported', async () => {
    await runCreditCheck(at('10:00'), { a: 6000 });
    await breach('hourlyPage', at('10:10'), { a: 6 });
    await clear('hourlyPage', at('10:50'));
    const summaryOf = (credits: number) => ({
      totalCredits: credits,
      accountCount: 1,
      topSpenders: [{ userId: 'a', creditsSpent: credits, accountCreatedAt: at('00:00', 9), email: null }],
    });
    const check = async (clock: string, credits: number) => {
      vi.setSystemTime(at(clock));
      mocks.findYoungAccountSpend.mockImplementation(async (_start: Date, end: Date) =>
        summaryOf(end.getTime() === at('10:10').getTime() ? 7000 : credits)
      );
      await creditCheck({ time: at(clock).toISOString() });
    };
    await check('11:00', 34_999);
    expect(posts()).toEqual(['warn', 'page']);
    await check('12:00', 35_000);
    expect(posts()).toEqual(['warn', 'page', 'page']);
    expect(lastPost()).toContain('`a` 7,000 credits then, 35,000 credits now');
  });

  it('posts one page when the recheck finishes while an alarm still looks up the same growth', async () => {
    const lines = [spend('a', '09:50', 6), spend('b', '09:50', 0.02), spend('b', '10:10', 6)];
    spendLog(...lines);
    await alarm('hourlyPage', '10:00', 6.02);
    await clear('hourlyPage', at('10:05'));
    const summed = mocks.runLogsInsightsQuery.getMockImplementation()!;
    let finishLookup = () => {};
    const held = new Promise<void>(resolve => (finishLookup = resolve));
    mocks.runLogsInsightsQuery.mockImplementationOnce(async query => {
      await held;
      return summed(query);
    });
    const relayed = alarm('hourlyPage', '10:15', 12.02);
    await vi.waitFor(() => expect(mocks.store.current?.event.signals).toMatchObject({ hourlyPage: { state: 'red' } }));
    await recheck(at('10:15'), 'hourlyPage');
    expect(posts()).toEqual(['page', 'resolved', 'page']);
    finishLookup();
    await relayed;
    expect(posts()).toEqual(['page', 'resolved', 'page']);
  });

  it('does not extend an event past its limit when the repeat failed to post', async () => {
    spendLog(spend('a', '09:50', 6), spend('a', '15:58', 40));
    await alarm('hourlyPage', '10:00', 6);
    mocks.fetch.mockResolvedValueOnce({ ok: false, status: 500, statusText: 'Server Error' });
    await expect(recheck(at('16:00'), 'hourlyPage')).rejects.toThrow('Slack webhook failed: 500');
    await breach('burst', at('16:01'), { a: 4 });
    expect(posts()).toEqual(['page', 'page', 'page']);
    expect(lastPost()).not.toContain('*Repeat page*');
  });
});
