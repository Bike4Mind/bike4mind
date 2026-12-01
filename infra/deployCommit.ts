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
 * The commit being deployed, stamped on every Function so dead-letter triage can tell which code
 * failed and whether a fix has shipped since. 'unknown' when the deploy runs outside a git checkout.
 */
export function resolveDeployCommit(root: string, readHead: (cwd: string) => string | undefined = gitHead): string {
  return parseDeployCommit(readHead(root)) ?? 'unknown';
}
