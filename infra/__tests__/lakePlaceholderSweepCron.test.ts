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
const CRON = readFileSync(path.join(REPO_ROOT, 'infra/cron.ts'), 'utf8');

describe('lakePlaceholderSweep cron', () => {
  const from = CRON.indexOf('const lakePlaceholderSweepCron = runsScheduledJobs');
  const cron = CRON.slice(from, CRON.indexOf('\n  : undefined;', from));

  it('runs the workers sweep handler daily in the VPC', () => {
    expect(from).toBeGreaterThanOrEqual(0);
    expect(cron).toMatch(/schedule:\s*'rate\(1 day\)'/);
    expect(cron).toMatch(/handler:\s*'apps\/workers\/src\/cron\/lakePlaceholderSweep\.handler'/);
    expect(cron).toMatch(/vpc:\s*lambdaVpc/);
    expect(cron).toMatch(/timeout:\s*'5 minutes'/);
  });

  it('is exported with the other crons', () => {
    expect(CRON).toMatch(/^\s+lakePlaceholderSweepCron,$/m);
  });
});
