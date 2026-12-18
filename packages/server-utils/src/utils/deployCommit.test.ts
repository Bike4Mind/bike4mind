import { afterEach, describe, expect, it } from 'vitest';
import { DEPLOY_COMMIT_ENV, currentDeployCommit, parseDeployCommit } from './deployCommit';

const sha = 'a'.repeat(40);

describe('deploy commit', () => {
  afterEach(() => {
    delete process.env[DEPLOY_COMMIT_ENV];
  });
  it('accepts only a full commit hash', () => {
    expect(parseDeployCommit(` ${sha.toUpperCase()}\n`)).toBe(sha);
    for (const value of [undefined, null, '', 'unknown', 'a'.repeat(7), 'g'.repeat(40), `${sha}a`])
      expect(parseDeployCommit(value)).toBeUndefined();
  });
  it('reports unknown when the function carries no stamped commit', () => {
    expect(currentDeployCommit()).toBe('unknown');
    process.env[DEPLOY_COMMIT_ENV] = '$LATEST';
    expect(currentDeployCommit()).toBe('unknown');
    process.env[DEPLOY_COMMIT_ENV] = sha;
    expect(currentDeployCommit()).toBe(sha);
  });
});
