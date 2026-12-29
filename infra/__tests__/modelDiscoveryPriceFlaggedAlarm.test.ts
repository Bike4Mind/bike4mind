/**
 * @vitest-environment node
 *
 * Pins the price-flag alarm to the series the discovery emitter writes. With treatMissingData
 * 'notBreaching', a drifted literal leaves the alarm OK forever.
 *
 * Text-matched, not executed: infra/ is an SST program and does not load outside `sst`.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const alarmsSource = readFileSync(path.join(repoRoot, 'infra/alarms.ts'), 'utf8');
const emitterSource = readFileSync(path.join(repoRoot, 'apps/workers/src/modelDiscovery/metrics.ts'), 'utf8');

const alarm = alarmsSource.match(
  /new aws\.cloudwatch\.MetricAlarm\('modelDiscoveryPriceFlagged', \{[\s\S]*?\n {2}\}\);/
)?.[0];

describe('model discovery price-flagged alarm', () => {
  it('watches the new-flag series the emitter writes', () => {
    expect(alarm).toMatch(/metricName: 'NewPriceFlags'/);
    expect(alarm).toMatch(/namespace: 'Lumina5\/ModelDiscovery'/);
    expect(alarm).toMatch(/dimensions: modelDiscoveryDimensions/);
    expect(emitterSource).toMatch(/count\('NewPriceFlags', metrics\.NewPriceFlags\)/);
    expect(emitterSource).toMatch(/MODEL_DISCOVERY_NAMESPACE = 'Lumina5\/ModelDiscovery'/);
  });

  it('fires on one new flag and clears before the next 6h run', () => {
    expect(alarm).toMatch(/comparisonOperator: 'GreaterThanThreshold'/);
    expect(alarm).toMatch(/threshold: 0,/);
    expect(alarm).toMatch(/statistic: 'Sum'/);
    expect(alarm).toMatch(/evaluationPeriods: 1,/);
    expect(alarm).toMatch(/period: 3600,/);
    expect(alarm).toMatch(/treatMissingData: 'notBreaching'/);
    expect(alarm).toMatch(/alarmActions: \[dlqAlarmTopic\.arn\]/);
  });
});
