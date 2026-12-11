/**
 * @vitest-environment node
 *
 * Text-matched, not executed: infra/ is an SST program and does not load outside `sst`.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (file: string) => readFileSync(path.join(REPO_ROOT, file), 'utf8');
const CRON = read('infra/feedbackEscalationSweep.ts');
const DLQ = read('infra/feedbackEscalationSweepDeadLetter.ts');

describe('feedbackEscalationSweep cron', () => {
  it('runs the workers handler hourly, only where scheduled jobs run, with no Lambda retries', () => {
    expect(CRON).toMatch(/schedule:\s*'rate\(1 hour\)'/);
    expect(CRON).toMatch(/handler:\s*'apps\/workers\/src\/cron\/feedbackEscalationSweep\.handler'/);
    expect(CRON).toMatch(/runsScheduledJobs\s*&&\s*feedbackEscalationSweepDeadLetter/);
    expect(CRON).toMatch(/retries:\s*0/);
    expect(DLQ).toMatch(/runsScheduledJobs\s*\?/);
  });

  it('sets APP_URL so each notice links to the report', () => {
    expect(CRON).toMatch(/APP_URL:\s*appUrlForLambdaEnv\(\)/);
  });

  it('dead-letters failed runs and alarms on them', () => {
    expect(CRON).toContain('transform: feedbackEscalationSweepDeadLetter.functionTarget');
    expect(CRON).toContain('feedbackEscalationSweepDeadLetter.allowRules(');
    expect(read('infra/dlqAlarms.ts')).toMatch(/label:\s*'feedback-escalation-sweep'/);
    expect(read('infra/cron.ts')).toContain("import './feedbackEscalationSweep';");
  });
});
