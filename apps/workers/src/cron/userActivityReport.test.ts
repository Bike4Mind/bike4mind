import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import dayjs from 'dayjs';

const h = vi.hoisted(() => ({
  generateDailyReport: vi.fn(),
  formatWeeklySlackMessage: vi.fn(),
  fetch: vi.fn(),
  acquire: vi.fn(),
  run: {
    result: undefined as undefined | { message: string },
    completed: false,
    context: {},
    callKey: 'generate',
    refreshProviderDeadline: vi.fn(),
    bindSubjects: vi.fn(),
    assertProviderReady: vi.fn(),
    assertDeliverable: vi.fn(),
    saveFallback: vi.fn(),
    retryable: vi.fn(),
    complete: vi.fn(),
    deliver: vi.fn(async (send: () => Promise<void>) => {
      await send();
    }),
  },
}));

vi.mock('@bike4mind/server-utils/services/activityInsightsRun', () => ({
  ActivityInsightsRun: { acquire: h.acquire },
}));
vi.mock('sst', () => ({ Resource: { App: { stage: 'production' } } }));
vi.mock('@bike4mind/server-utils/utils/config', () => ({ Config: { MONGODB_URI: 'mongodb://x/%STAGE%' } }));
vi.mock('@bike4mind/database', () => ({
  connectDB: vi.fn(),
  counterLogRepository: {},
  adminSettingsRepository: {},
}));
vi.mock('@bike4mind/services', () => ({
  isPlatformCompletionAccountingError: (error: unknown) => !!error && typeof error === 'object' && 'reason' in error,
  counterService: {
    generateDailyReport: h.generateDailyReport,
    generateAgnosticAiInsights: vi.fn().mockResolvedValue(null),
    formatWeeklySlackMessage: h.formatWeeklySlackMessage,
    formatCustomSlackMessage: vi.fn().mockReturnValue('daily'),
  },
}));
vi.mock('@bike4mind/utils', () => ({ getSettingsMap: vi.fn().mockResolvedValue({}) }));
vi.mock('@bike4mind/server-utils/services/operationsModelService', () => ({
  getEffectiveApiKeyByBackend: vi.fn(),
  OperationsModelService: { getOperationsModel: vi.fn().mockRejectedValue(new Error('no model')) },
}));
vi.mock('@bike4mind/server-utils/integrations/slack/slack', () => ({
  resolveSlackWebhookUrl: () => 'https://hooks.example.com/x',
}));

import { connectDB } from '@bike4mind/database';
import { ACTIVITY_INSIGHTS_METRICS_MAX_TIME_MS, ACTIVITY_INSIGHTS_SOCKET_TIMEOUT_MS } from '@bike4mind/common';
import { handler, previousIsoWeek } from './userActivityReport';

const context = {
  awsRequestId: 'req',
  functionName: 'fn',
  functionVersion: '1',
  getRemainingTimeInMillis: () => 300_000,
} as Parameters<typeof handler>[1];

describe('previousIsoWeek', () => {
  it.each([
    ['Monday 05:00 UTC, when the cron fires', '2026-10-26T05:00:00Z'],
    ['Monday 00:00 UTC', '2026-10-26T00:00:00Z'],
    ['Sunday 23:59 UTC', '2026-11-01T23:59:59Z'],
  ])('returns the last completed Monday..Sunday on %s', (_label, now) => {
    expect(previousIsoWeek(dayjs(now))).toEqual({ startDate: '2026-10-19', endDate: '2026-10-25' });
  });
});

describe('weekly user activity report handler', () => {
  beforeEach(() => {
    h.run.result = undefined;
    h.run.completed = false;
    h.acquire.mockResolvedValue(h.run);
    h.run.saveFallback.mockImplementation(async result => {
      h.run.result = result;
    });
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-26T05:00:00Z'));
    h.generateDailyReport.mockResolvedValue({ metrics: {}, userActivity: undefined });
    h.formatWeeklySlackMessage.mockReturnValue('weekly');
    vi.stubGlobal('fetch', h.fetch);
    h.fetch.mockResolvedValue({ ok: true, status: 200 });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('reports the week that just ended, not the one that started at midnight', async () => {
    const result = await handler(
      { reportType: 'weekly', eventId: 'event-one', scheduledAt: '2026-10-26T05:00:00Z' },
      context
    );

    expect(h.generateDailyReport).toHaveBeenCalledWith(
      { date: '2026-10-19', startDate: '2026-10-19', endDate: '2026-10-25' },
      expect.anything()
    );
    expect(h.formatWeeklySlackMessage).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ weekStart: '2026-10-19', weekEnd: '2026-10-25' })
    );
    expect(result).toEqual({ status: 'success', reportType: 'weekly', date: '2026-10-19 to 2026-10-25' });
  });

  it('connects with a socket timeout above the metrics query limit', async () => {
    await handler({ reportType: 'weekly', eventId: 'event-one', scheduledAt: '2026-10-26T05:00:00Z' }, context);

    expect(ACTIVITY_INSIGHTS_SOCKET_TIMEOUT_MS).toBeGreaterThan(ACTIVITY_INSIGHTS_METRICS_MAX_TIME_MS);
    expect(connectDB).toHaveBeenCalledExactlyOnceWith('mongodb://x/production', expect.anything(), {
      socketTimeoutMS: ACTIVITY_INSIGHTS_SOCKET_TIMEOUT_MS,
    });
  });

  it('posts the formatted message to the Slack webhook as JSON', async () => {
    await handler({ reportType: 'weekly', eventId: 'event-one', scheduledAt: '2026-10-26T05:00:00Z' }, context);

    expect(h.fetch).toHaveBeenCalledTimes(1);
    expect(h.fetch).toHaveBeenCalledWith('https://hooks.example.com/x', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'weekly' }),
    });
  });

  it('propagates a Slack transport failure', async () => {
    h.fetch.mockRejectedValue(new Error('webhook down'));

    await expect(
      handler({ reportType: 'weekly', eventId: 'event-one', scheduledAt: '2026-10-26T05:00:00Z' }, context)
    ).rejects.toThrow();
    expect(h.run.retryable).toHaveBeenCalledOnce();
  });

  it('rejects when Slack answers with an error status', async () => {
    h.fetch.mockResolvedValue({ ok: false, status: 500 });

    await expect(
      handler({ reportType: 'weekly', eventId: 'event-one', scheduledAt: '2026-10-26T05:00:00Z' }, context)
    ).rejects.toThrow();
    expect(h.run.retryable).toHaveBeenCalledOnce();
  });
});

describe('scheduled report recovery', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });
  it('keeps the original daily period across a midnight retry', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-27T00:01:00Z'));
    h.run.result = undefined;
    h.acquire.mockResolvedValue(h.run);
    h.run.saveFallback.mockImplementation(async result => {
      h.run.result = result;
    });
    h.generateDailyReport.mockResolvedValue({ logs: [], metrics: {} });
    h.fetch.mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', h.fetch);
    await handler({ reportType: 'daily', eventId: 'original', scheduledAt: '2026-10-26T23:59:00Z' }, context);
    expect(h.generateDailyReport).toHaveBeenCalledWith({ date: '2026-10-26' }, expect.anything());
    expect(h.acquire).toHaveBeenCalledWith(
      expect.objectContaining({ executionId: 'original', startDate: '2026-10-26' }),
      expect.anything()
    );
  });
  it('delivers the saved message without generating another report', async () => {
    h.run.result = { message: 'saved historical report' };
    h.acquire.mockResolvedValue(h.run);
    h.fetch.mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', h.fetch);
    await handler({ reportType: 'daily', eventId: 'original', scheduledAt: '2026-10-26T23:59:00Z' }, context);
    expect(h.generateDailyReport).not.toHaveBeenCalled();
    expect(h.fetch.mock.calls[0][1].body).toBe(JSON.stringify({ text: 'saved historical report' }));
  });
  it('rejects a schedule without durable event identity before generating a report', async () => {
    await expect(handler({ reportType: 'daily' } as never, context)).rejects.toThrow('original event identity');
    expect(h.generateDailyReport).not.toHaveBeenCalled();
  });
});
