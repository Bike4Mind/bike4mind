/** Set on every deployed `sst.aws.Function` by the transform in sst.config.ts. */
export const DEPLOY_COMMIT_ENV = 'B4M_DEPLOY_COMMIT';

const COMMIT_RE = /^[0-9a-f]{40}$/;

export function parseDeployCommit(value: string | undefined | null): string | undefined {
  const commit = value?.trim().toLowerCase();
  return commit && COMMIT_RE.test(commit) ? commit : undefined;
}

export function currentDeployCommit(): string {
  return parseDeployCommit(process.env[DEPLOY_COMMIT_ENV]) ?? 'unknown';
}
