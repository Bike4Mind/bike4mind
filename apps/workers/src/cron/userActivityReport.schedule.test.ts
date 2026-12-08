import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
const source = readFileSync(new URL('../../../../infra/cron.ts', import.meta.url), 'utf8');
const declaration = source.slice(
  source.indexOf('const dailyUserActivityReport ='),
  source.indexOf('const signupBaselineReport =')
);
describe('activity schedule payloads', () => {
  it('preserves each actual EventBridge identity and scheduled time with the report type', () => {
    const cron = vi.fn(function () {});
    runInNewContext(declaration, {
      sst: { aws: { Cron: cron } },
      runsScheduledJobs: true,
      userActivityReportFunction: { arn: 'report-function' },
      $app: { stage: 'production' },
    });
    expect(cron).toHaveBeenCalledTimes(2);
    for (const [index, kind] of ['daily', 'weekly'].entries()) {
      const args = cron.mock.calls[index][1] as { transform: { target: (target: Record<string, unknown>) => void } };
      const target: Record<string, unknown> = { input: '{}' };
      args.transform.target(target);
      expect(target.input).toBeUndefined();
      const transformer = target.inputTransformer as { inputPaths: Record<string, string>; inputTemplate: string };
      expect(transformer.inputPaths).toEqual({ eventId: '$.id', scheduledAt: '$.time' });
      const payload = JSON.parse(
        transformer.inputTemplate
          .replace('<eventId>', JSON.stringify('original-event'))
          .replace('<scheduledAt>', JSON.stringify('2026-12-02T23:59:00Z'))
      );
      expect(payload).toEqual({ reportType: kind, eventId: 'original-event', scheduledAt: '2026-12-02T23:59:00Z' });
    }
  });
});
