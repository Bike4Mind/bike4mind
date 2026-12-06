import { describe, expect, it, vi } from 'vitest';
import type { ICounterLogRepository } from '@bike4mind/common';
import { generateDailyReport } from './generateReport';
const logger = { info: vi.fn(), log: vi.fn(), error: vi.fn(), warn: vi.fn() };
function adapters(
  facet: Record<string, unknown> = {
    privacySubjectIds: ['comparison-user'],
    topUsers: [{ _id: 'leader-user', email: 'leader@example.test', interactions: 1 }],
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
            userId: 'raw-user',
            user: { email: 'raw@example.test' },
          },
        ]),
      } as unknown as ICounterLogRepository,
    },
  };
}
describe('activity report subject provenance', () => {
  it('unions actual comparison, late raw-log, and leaderboard subjects before retention', async () => {
    const context = adapters();
    const report = await generateDailyReport({ date: '2026-12-02' }, context);
    expect(report.privacySubjectIds?.sort()).toEqual(['comparison-user', 'leader-user', 'raw-user']);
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
