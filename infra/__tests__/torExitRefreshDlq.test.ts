// @vitest-environment node
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const section = (source: string, start: string, end: string) => {
  const from = source.indexOf(start);
  expect(from).toBeGreaterThanOrEqual(0);
  return source.slice(from, source.indexOf(end, from));
};

describe('tor exit list refresh infra', () => {
  it('registers a DLQ alarm for the cron-sourced queue', () => {
    const block = section(read('infra/dlqAlarms.ts'), 'if (torExitRefreshDeadLetter)', '\n  }\n');
    expect(block).toContain("label: 'tor-exit-refresh'");
    expect(block).toContain('queue: torExitRefreshDeadLetter.queue,');
  });

  it('alarms on the metric the handler emits', () => {
    const alarm = section(read('infra/alarms.ts'), "MetricAlarm('torExitRefreshFailures'", '\n    });');
    const handler = read('apps/workers/src/cron/torExitRefresh.ts');
    for (const name of ['Lumina5/TorExitList', 'RefreshFailures']) {
      expect(alarm).toContain(`'${name}'`);
      expect(handler).toContain(`'${name}'`);
    }
    expect(alarm).toContain('dimensions: { Stage: $app.stage }');
  });
});
