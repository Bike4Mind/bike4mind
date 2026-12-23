/**
 * @vitest-environment node
 *
 * Pins the voice plan minute alarms to the 0/1 flags the hold sweep publishes
 * (publishVoicePlanMetrics). With treatMissingData 'notBreaching', a drifted literal leaves the
 * alarm OK forever and every other suite green.
 *
 * Text-matched, not executed: infra/ is an SST program and does not load outside `sst`.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ALARMS_SOURCE = readFileSync(path.join(REPO_ROOT, 'infra/alarms.ts'), 'utf8');
const EMITTER_SOURCE = readFileSync(path.join(REPO_ROOT, 'apps/workers/src/cron/voiceHoldSweep.ts'), 'utf8');

const ALARMS = [
  { id: 'voicePlanMinutesWarning', metric: 'PlanMinutesOverWarn', severity: 'Medium' },
  { id: 'voiceFreeTierPaused', metric: 'FreeVoicePaused', severity: 'High' },
] as const;

function alarmBlock(id: string): string | undefined {
  return ALARMS_SOURCE.match(
    new RegExp(`new aws\\.cloudwatch\\.MetricAlarm\\('${id}', \\{[\\s\\S]*?\\n {2}\\}\\);`)
  )?.[0];
}

describe('voice plan minute alarms', () => {
  it('the sweep emits each flag as 0/1 in the voice namespace, dimensioned by Stage only', () => {
    expect(EMITTER_SOURCE).toMatch(/const dimensions = \{ Stage: stage \};/);
    expect(EMITTER_SOURCE).toMatch(/emitMetrics\(VOICE_NAMESPACE,/);
    for (const { metric } of ALARMS) {
      expect(EMITTER_SOURCE).toMatch(
        new RegExp(`name: VOICE_METRICS\\.${metric},\\s*value: status\\.\\w+ \\? 1 : 0,\\s*dimensions,`)
      );
    }
  });

  for (const { id, metric, severity } of ALARMS) {
    describe(id, () => {
      const alarm = alarmBlock(id);

      it('is found in infra/alarms.ts, inside the monitored-stage block', () => {
        expect(alarm).toBeDefined();
        const monitoredStart = ALARMS_SOURCE.indexOf('if (isMonitoredStage) {');
        expect(monitoredStart).toBeGreaterThan(-1);
        expect(ALARMS_SOURCE.indexOf(`MetricAlarm('${id}'`)).toBeGreaterThan(monitoredStart);
      });

      it('watches the Stage-dimensioned flag the sweep writes', () => {
        expect(alarm).toMatch(new RegExp(`metricName: VOICE_METRICS\\.${metric}\\b`));
        expect(alarm).toMatch(/namespace: VOICE_NAMESPACE/);
        expect(alarm).toMatch(/dimensions: \{ Stage: \$app\.stage \}/);
      });

      it('fires on any run that raised the flag and stays OK when no run reports', () => {
        expect(alarm).toMatch(/comparisonOperator: 'GreaterThanThreshold'/);
        expect(alarm).toMatch(/statistic: 'Maximum'/);
        expect(alarm).toMatch(/threshold: 0,/);
        expect(alarm).toMatch(/evaluationPeriods: 1,/);
        expect(alarm).toMatch(/treatMissingData: 'notBreaching'/);
      });

      it('pages the existing alarm topic at its severity', () => {
        expect(alarm).toMatch(/alarmActions: \[dlqAlarmTopic\.arn\]/);
        expect(alarm).toMatch(new RegExp(`Severity: '${severity}'`));
      });
    });
  }
});
