// @vitest-environment node
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ZAP_SCHEDULE } from './scanSchedule';

const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();

describe('ZAP_SCHEDULE', () => {
  it('matches the cron of the website scan workflow', () => {
    const workflow = readFileSync(join(root, '.github/workflows/website-owasp-zap.yml'), 'utf8');
    const cron = workflow.match(/^\s*-\s*cron:\s*'([^']+)'/m)?.[1];
    const { minute, hour, weekday } = ZAP_SCHEDULE;
    expect(cron).toBe(`${minute} ${hour} * * ${weekday}`);
  });
});
