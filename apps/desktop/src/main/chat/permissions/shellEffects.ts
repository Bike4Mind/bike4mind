import type { ApprovalReasonCode, CodedReason } from './approvalReasons';
import {
  commandWords,
  CONTAINER_CLIS,
  ghApiMethod,
  gitSubcommandIndex,
  operands,
  runnerCall,
  VALUED_GH_OPTIONS,
} from './commandWords';

/**
 * Effects of a shell command that stop "Approve for me" but not Full access: each is a scan fact and a
 * reason the card asks. The floor
 * (hardFloor.ts) holds the irreversible ones in every mode; what is here can be undone or is a
 * normal step of some tasks, so whether the user meant it is the question.
 *
 * Must stay in sync with: hardFloor.ts (a `gh pr merge` or a volume delete is the floor's, not this
 * module's) and shellTools.ts (which reports these as stopping auto only).
 */
export function shellEffectReasons(
  commands: readonly { words: string; nestedWords?: readonly string[] }[]
): CodedReason[] {
  const reasons: CodedReason[] = [];
  const add = (code: ApprovalReasonCode, sentence: string): void => {
    if (!reasons.some(([existing]) => existing === code)) reasons.push([code, sentence]);
  };
  for (const text of commands.flatMap(command => [command.words, ...(command.nestedWords ?? [])])) {
    const { words, invoked } = commandWords(text);
    if (writesRemotely(words)) {
      add('outbound-write', 'Sends a change to another service, such as a request with a body or a comment.');
    }
    if (prunesBroadly(words)) add('broad-cleanup', 'Removes every unused container image, build cache or container.');
    if (runsDownloadedPackage(invoked)) {
      add('remote-package', 'Downloads a package and runs it, so what runs is not in the project.');
    }
    if (discardsChanges(words)) add('discards-changes', 'Discards changes that were not committed.');
  }
  return reasons;
}

function writesRemotely(words: readonly string[]): boolean {
  switch (words[0]) {
    case 'curl':
      return curlWrites(words);
    case 'wget':
      return wgetWrites(words);
    case 'http':
    case 'https':
    case 'xh':
      return httpieWrites(words);
    case 'gh':
      return ghWrites(words);
    default:
      return false;
  }
}

const READ_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);
const CURL_BODY = /^--(data|data-[a-z]+|json|form|form-string|upload-file)(=|$)/;

function curlWrites(words: readonly string[]): boolean {
  let method: string | null = null;
  let body = false;
  let query = false;
  for (let index = 1; index < words.length; index += 1) {
    const word = words[index];
    if (word === '-G' || word === '--get') query = true;
    else if (word === '--request') method = words[index + 1] ?? '';
    else if (word.startsWith('--request=')) method = word.slice('--request='.length);
    else if (CURL_BODY.test(word)) body = true;
    else if (/^-[a-zA-Z]+$/.test(word)) {
      // A cluster of short options (`-sX POST`, `-XPOST`, `-sd @f`): X takes the rest or the next word.
      const cluster = word.slice(1);
      const methodAt = cluster.indexOf('X');
      const flags = methodAt >= 0 ? cluster.slice(0, methodAt) : cluster;
      if (/[dFT]/.test(flags)) body = true;
      if (flags.includes('G')) query = true;
      if (methodAt >= 0) method = cluster.slice(methodAt + 1) || (words[index + 1] ?? '');
    }
  }
  const upper = method?.toUpperCase() ?? null;
  const writes = upper !== null ? !READ_METHODS.has(upper) : body && !query;
  return writes && !onlyLoopback(words);
}

function wgetWrites(words: readonly string[]): boolean {
  const writes = words.some(word => {
    if (/^--(post|body)-(data|file)(=|$)/.test(word)) return true;
    const method = /^--method=(.+)$/.exec(word);
    return method !== null && !READ_METHODS.has(method[1].toUpperCase());
  });
  return writes && !onlyLoopback(words);
}

/**
 * HTTPie and xh: `http POST url a=1`; data items (`=`, `:=`, `@`, `=@`, `:=@`) imply a POST.
 * `name==value` is a URL query parameter, so it never makes a request a write.
 */
function httpieWrites(words: readonly string[]): boolean {
  const [first, ...rest] = operands(words);
  const method = first !== undefined && /^[A-Z]+$/.test(first) ? first : null;
  const items = (method ? rest.slice(1) : rest).some(word => /^[^=:/]+(:=|=(?!=)|@)/.test(word));
  const writes = method !== null ? !READ_METHODS.has(method) : items;
  return writes && !onlyLoopback(words);
}

/**
 * `gh` subcommands that speak on, or change the state of, an issue or pull request that already exists.
 * `edit` (labels, title) and `pin` are routine, reversible metadata and are left to the mode.
 */
const GH_THREAD_WRITES: ReadonlySet<string> = new Set([
  'comment',
  'review',
  'close',
  'reopen',
  'lock',
  'unlock',
  'transfer',
]);
/** `gh api` options that take the next word as their value, so the endpoint is the first other operand. */
const GH_API_VALUED: ReadonlySet<string> = new Set([
  ...VALUED_GH_OPTIONS,
  '-X',
  '--method',
  '-f',
  '-F',
  '--field',
  '--raw-field',
  '-H',
  '--header',
  '--input',
  '-q',
  '--jq',
  '--template',
  '-p',
  '--preview',
  '--hostname',
  '--cache',
]);
const GH_API_FIELDS = /^(-f|-F|--field|--raw-field|--input)(=|$)|^-[fF]\S/;

function ghWrites(words: readonly string[]): boolean {
  const [group, verb] = operands(words, VALUED_GH_OPTIONS);
  if (group === 'issue' || group === 'pr') return GH_THREAD_WRITES.has(verb ?? '');
  if (group !== 'api') return false;
  if (operands(words, GH_API_VALUED)[1] === 'graphql') return words.some(word => /\bmutation\b/.test(word));
  const method = ghApiMethod(words);
  // Fields make `gh api` send a POST unless a method says otherwise.
  const writes = method !== null ? !READ_METHODS.has(method) : words.some(word => GH_API_FIELDS.test(word));
  return writes && !editsThreadMetadata(method ?? 'POST', operands(words, GH_API_VALUED)[1] ?? '');
}

/**
 * The API form of `gh pr|issue edit`: a PATCH of the issue or pull request itself (title, body, state
 * fields aside from a merge) or a write of its labels, which the mode decides as it does `edit`.
 */
function editsThreadMetadata(method: string, endpoint: string): boolean {
  const path = endpoint.replace(/^\//, '').replace(/[?#].*$/, '');
  if (method === 'PATCH') return /^repos\/[^/]+\/[^/]+\/(pulls|issues)\/[^/]+$/.test(path);
  return (method === 'POST' || method === 'PUT') && /^repos\/[^/]+\/[^/]+\/issues\/[^/]+\/labels$/.test(path);
}

/** Whether every URL the words name is on this computer; false when none is named. */
function onlyLoopback(words: readonly string[]): boolean {
  const hosts = words.slice(1).flatMap(word => {
    const host = urlHost(word);
    return host === null ? [] : [host];
  });
  return hosts.length > 0 && hosts.every(isLoopback);
}

function urlHost(word: string): string | null {
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\/(\[[^\]]*\]|[^/:?#]+)/i.exec(word);
  if (withScheme) return withScheme[1].toLowerCase();
  const bare = /^(localhost|127(?:\.\d+){3}|0\.0\.0\.0|\[::1\]|[a-z0-9-]+\.localhost)(?::\d+)?(?:[/?#]|$)/i.exec(word);
  return bare ? bare[1].toLowerCase() : null;
}

function isLoopback(host: string): boolean {
  return (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    /^127(\.\d+){3}$/.test(host) ||
    host === '0.0.0.0' ||
    host === '[::1]'
  );
}

/** `prune` subcommands of a container CLI; a volume prune is the floor's (hardFloor.ts). */
const PRUNED_GROUPS: ReadonlySet<string> = new Set(['system', 'image', 'container', 'builder', 'buildx', 'network']);

function prunesBroadly(words: readonly string[]): boolean {
  if (!CONTAINER_CLIS.has(words[0])) return false;
  const [group, verb] = operands(words);
  return verb === 'prune' && PRUNED_GROUPS.has(group ?? '') && !words.includes('--volumes');
}

/**
 * A runner call that fetches its package from a registry: `pnpm dlx` and `yarn dlx` always do, and
 * `npx`-style runners do for a named package (`-p pkg`) or a version (`pkg@latest`). A bare
 * `npx prettier` runs the project's own copy when there is one, so it is left to the scan.
 */
function runsDownloadedPackage(invoked: readonly string[]): boolean {
  const call = runnerCall(invoked);
  if (!call) return false;
  if (call.subcommand === 'dlx') return true;
  const options = invoked.slice(1, call.start);
  if (options.some(word => word === '-p' || word === '--package' || /^--package=/.test(word))) return true;
  const spec = invoked[call.start];
  // A version after the name: `pkg@1`, `@scope/pkg@latest` (the scope's own `@` is the first character).
  return spec !== undefined && spec.indexOf('@', 1) > 0;
}

function discardsChanges(words: readonly string[]): boolean {
  const index = gitSubcommandIndex(words);
  if (index < 0) return false;
  const rest = words.slice(index + 1);
  const has = (...options: string[]): boolean => rest.some(word => options.includes(word));
  switch (words[index]) {
    case 'restore': {
      // Only `--staged` leaves the working tree as it is.
      const staged = rest.some(word => word === '--staged' || /^-[a-zA-Z]*S/.test(word));
      const worktree = rest.some(word => word === '--worktree' || /^-[a-zA-Z]*W/.test(word));
      return !staged || worktree;
    }
    case 'checkout': {
      const dashes = rest.indexOf('--');
      return (dashes >= 0 && dashes < rest.length - 1) || has('-f', '--force', '.');
    }
    case 'switch':
      return has('--discard-changes', '-f', '--force');
    case 'reset':
      return has('--hard');
    case 'stash':
      return ['drop', 'clear'].includes(operands(['git', ...rest])[0] ?? '');
    default:
      return false;
  }
}
