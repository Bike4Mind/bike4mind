import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveDeployCommit } from '../deployCommit';

const sha = '0123456789abcdef0123456789abcdef01234567';

describe('resolveDeployCommit', () => {
  it('stamps the checked-out commit', () => {
    expect(resolveDeployCommit('/repo', () => `${sha}\n`)).toBe(sha);
  });
  it('falls back to unknown outside a git checkout', () => {
    expect(resolveDeployCommit('/repo', () => undefined)).toBe('unknown');
    expect(resolveDeployCommit('/repo', () => 'fatal: not a git repository')).toBe('unknown');
  });
  it('is applied to every Function through the global transform', () => {
    const config = readFileSync(join(__dirname, '../../sst.config.ts'), 'utf8');
    const transform = config.slice(config.indexOf('$transform(sst.aws.Function'));
    expect(transform).toMatch(/\[DEPLOY_COMMIT_ENV\]: DEPLOY_COMMIT/);
  });
});
