import { describe, expect, it, vi } from 'vitest';
import type { ICounterLogRepository } from '@bike4mind/common';
import { generateDailyReport } from './generateReport';
const logger = { info: vi.fn(), log: vi.fn(), error: vi.fn(), warn: vi.fn() };
function adapters(
  facet: Record<string, unknown> = {
    privacySubjectIds: ['aaaaaaaaaaaaaaaaaaaaaaaa'],
    topUsers: [{ _id: 'bbbbbbbbbbbbbbbbbbbbbbbb', email: 'leader@example.test', interactions: 1 }],
  }
) {
  return {
    privacySubjectLimit: 5,
    logger: logger as never,
    db: {
      counterLogs: {
        metricsByDate: vi.fn().mockResolvedValue([facet]),
        findAllWithUserByDate: vi.fn().mockResolvedValue([
          {
            datetime: new Date('2026-12-02T12:00Z'),
            counterName: 'Model Started',
            counterValue: 1,
            userId: 'cccccccccccccccccccccccc',
            user: { email: 'raw@example.test' },
          },
        ]),
      } as unknown as ICounterLogRepository,
    },
  };
}
describe('activity report subject provenance', () => {
  it('filters every provenance input before counting without dropping service metrics or logs', async () => {
    const context = adapters({
      privacySubjectIds: ['fleet-usage-export', '0'.repeat(24), 'a'.repeat(24), 'A'.repeat(24)],
      topUsers: [
        { _id: 'SYSTEM', email: '', interactions: 1 },
        { _id: 'B'.repeat(24), email: 'leader@example.test', interactions: 1 },
      ],
      thisWeek: [{ _id: 'fleet-usage-export', count: 7 }],
    });
    context.privacySubjectLimit = 3;
    const report = await generateDailyReport({ date: '2026-12-02' }, context);
    expect(report.privacySubjectIds?.sort()).toEqual(['a'.repeat(24), 'b'.repeat(24), 'c'.repeat(24)]);
    expect(report.logs[0].userId).toBe('c'.repeat(24));
    expect(report.metrics['fleet-usage-export'].weeklyTotal).toBe(7);
  });
  it('filters non-person raw-log and leaderboard escape hatches at the final union', async () => {
    const context = adapters({
      privacySubjectIds: [],
      topUsers: [{ _id: 'SYSTEM', email: '', interactions: 1 }],
    });
    context.db.counterLogs.findAllWithUserByDate = vi.fn().mockResolvedValue([
      {
        datetime: new Date('2026-12-02T12:00Z'),
        counterName: 'Export',
        counterValue: 2,
        userId: 'fleet-usage-export',
        user: { email: '' },
      },
    ]);
    const report = await generateDailyReport({ date: '2026-12-02' }, context);
    expect(report.privacySubjectIds).toEqual([]);
    expect(report.logs[0]).toMatchObject({ userId: 'fleet-usage-export', totalValue: 2 });
  });
  it('keeps missing real person IDs for downstream fail-closed admission', async () => {
    const context = adapters({ privacySubjectIds: ['d'.repeat(24)], topUsers: [] });
    expect((await generateDailyReport({ date: '2026-12-02' }, context)).privacySubjectIds?.sort()).toEqual([
      'c'.repeat(24),
      'd'.repeat(24),
    ]);
  });
  it('unions actual comparison, late raw-log, and leaderboard subjects before retention', async () => {
    const context = adapters();
    const report = await generateDailyReport({ date: '2026-12-02' }, context);
    expect(report.privacySubjectIds?.sort()).toEqual([
      'aaaaaaaaaaaaaaaaaaaaaaaa',
      'bbbbbbbbbbbbbbbbbbbbbbbb',
      'cccccccccccccccccccccccc',
    ]);
    expect(context.db.counterLogs.metricsByDate).toHaveBeenCalledWith('2026-12-02', undefined, 5);
    expect(report.logs[0].userEmail).toBe('raw@example.test');
  });
  it('does not invent empty provenance when an old adapter omitted it', async () => {
    await expect(generateDailyReport({ date: '2026-12-02' }, adapters({ topUsers: [] }))).rejects.toThrow(
      'subject provenance is missing'
    );
  });
  it('fails closed rather than truncate the merged provenance set', async () => {
    const context = adapters();
    context.privacySubjectLimit = 2;
    await expect(generateDailyReport({ date: '2026-12-02' }, context)).rejects.toThrow('exceeds its limit');
  });
});
