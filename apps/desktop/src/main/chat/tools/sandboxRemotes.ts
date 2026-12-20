import { readGitRemoteUrls, rewritesGitHubUrls, urlOnAllowlist, type GitRemoteUrlReader } from './sandboxHosts';
import type { AllowedHost } from './sandboxProxy';
import { namedGitRemote, PLAIN_GIT_WORD, programOf, subcommandOf, type GitRemoteUrls } from './sandboxRouting';
import { readOnlyGh, wordValue, type ShellCommand, type ShellScan } from './shellScan';

/**
 * git subcommands that change neither the branch, its upstream nor a remote's URL. Any other git word earlier in the
 * call (a form that changes them, or an unknown word that may be an alias) leaves a later remote unresolved.
 */
const INERT_GIT = new Set([
  'status',
  'log',
  'diff',
  'show',
  'add',
  'commit',
  'stash',
  'rev-parse',
  'fetch',
  'ls-remote',
]);
/** Parts that cannot change the branch, upstream or a remote; gh too when `readOnlyGh` says it only reads. */
const INERT_PROGRAMS = new Set(['cd', 'pushd', 'popd', 'echo', 'true', 'pwd', 'ls', 'jq']);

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
      // Words bash may expand (braces, globs, quotes) can run a different subcommand than the one compared.
      const inert =
        INERT_GIT.has(sub) &&
        parsed.args.every(arg => PLAIN_GIT_WORD.test(arg)) &&
        !(sub === 'stash' && parsed.args.some(arg => wordValue(arg) === 'branch'));
      if (!inert) remoteMayChange = branchMayChange = true;
    } else if (!INERT_PROGRAMS.has(parsed.program) && !(parsed.program === 'gh' && readOnlyGh(parsed.args))) {
      remoteMayChange = branchMayChange = true;
    }
  }
  return resolved;
}

/** Whether the git config of any folder a git part of `scan` runs in rewrites github.com URLs (`rewritesGitHubUrls`). */
export async function githubUrlsRewritten(
  scan: ShellScan,
  rewrites: (folder: string) => Promise<boolean> = rewritesGitHubUrls
): Promise<boolean> {
  const folders = new Set(scan.commands.flatMap(entry => (entry.gitFolder ? [entry.gitFolder] : [])));
  for (const folder of folders) if (await rewrites(folder)) return true;
  return false;
}
