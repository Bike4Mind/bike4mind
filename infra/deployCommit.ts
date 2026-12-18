import { execFileSync } from 'node:child_process';
import { parseDeployCommit } from '../packages/server-utils/src/utils/deployCommit';

function gitHead(cwd: string): string | undefined {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return undefined;
  }
}

/**
 * The commit being deployed, stamped on every sst.aws.Function so dead-letter triage can tell which
 * code failed and whether a fix has shipped since. The deployer's B4M_DEPLOYED_REVISION wins: it names
 * the core commit even when the deploy checkout carries more on top. 'unknown' when neither is a commit.
 */
export function resolveDeployCommit(
  root: string,
  env: Record<string, string | undefined> = process.env,
  readHead: (cwd: string) => string | undefined = gitHead
): string {
  return parseDeployCommit(env.B4M_DEPLOYED_REVISION) ?? parseDeployCommit(readHead(root)) ?? 'unknown';
}
