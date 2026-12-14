import { readGitRemoteUrls, urlOnAllowlist, type GitRemoteUrlReader } from './sandboxHosts';
import type { AllowedHost } from './sandboxProxy';
import { namedGitRemote, programOf, subcommandOf, type GitRemoteUrls } from './sandboxRouting';
import type { ShellCommand, ShellScan } from './shellScan';

/** git forms that change the checked-out branch or its upstream, so a later bare fetch or pull may use another remote. */
const BRANCH_CHANGING = new Set(['checkout', 'switch', 'branch', 'reset', 'rebase', 'worktree', 'pull', 'merge']);
/** git forms that change which URL a remote name means. */
const REMOTE_CHANGING = new Set(['remote', 'config']);
/** Parts that cannot change the branch, upstream or a remote. */
const INERT_PROGRAMS = new Set(['cd', 'pushd', 'popd', 'echo', 'true', 'pwd', 'ls']);

/**
 * Resolves, for each git `fetch`, `pull` or `ls-remote` part of `scan` that names a remote (or implies one), the URLs
 * git will use, read in the folder the scan places that part in. A part gets none (and keeps its route) when the scan
 * cannot place it, an earlier part could change the remote (or, for an implied remote, the branch), git cannot say, or
 * a URL is not on `allowlist`. Classification only: nothing here runs a network command.
 */
export async function gitRemoteUrlsFor(
  scan: ShellScan,
  allowlist: readonly AllowedHost[],
  read: GitRemoteUrlReader = readGitRemoteUrls
): Promise<GitRemoteUrls> {
  const resolved = new Map<ShellCommand, readonly string[]>();
  let remoteMayChange = false;
  let branchMayChange = false;
  for (const entry of scan.commands) {
    const parsed = programOf(entry.text);
    if (!parsed) {
      remoteMayChange = branchMayChange = true;
      continue;
    }
    const sub = parsed.program === 'git' ? (subcommandOf('git', parsed.args) ?? '') : '';
    const remote = parsed.program === 'git' && entry.coverable && !entry.unread ? namedGitRemote(parsed.args) : null;
    if (remote && entry.gitFolder && !remoteMayChange && (remote.name !== null || !branchMayChange)) {
      const urls = await read(entry.gitFolder, remote.name).catch(() => null);
      if (urls && urls.every(url => urlOnAllowlist(allowlist, url))) resolved.set(entry, urls);
    }
    if (parsed.program === 'git') {
      if (REMOTE_CHANGING.has(sub)) remoteMayChange = true;
      if (BRANCH_CHANGING.has(sub)) branchMayChange = true;
    } else if (!INERT_PROGRAMS.has(parsed.program)) {
      remoteMayChange = branchMayChange = true;
    }
  }
  return resolved;
}
