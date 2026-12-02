import { basename } from 'node:path';
import { withoutWrappers } from '../tools/shellScan';
import type { ApprovalPrompt } from '../tools/types';
import type { ApprovalReasonCode, CodedReason } from './approvalReasons';

/**
 * The hard floor: the short list of irreversible and protected actions that no approval mode lets
 * through unasked, Full access included, and that no saved allow rule or prefix allowance covers.
 * A command Desktop cannot check (unfollowable, unparsed, an unlisted git form) is not a floor item
 * unless it may reach a protected location: it still asks in every mode through the tool's own
 * `askInFull`, and the user's rules may cover it.
 *
 * ChatService.awaitApproval consults it right after the user's deny rules and before everything
 * else (ask rules, allow rules, "Allow in this chat", the mode), so the order is:
 * deny rule -> hard floor -> ask rule -> allow rules -> mode. A floor stop is answered on a card;
 * only an exact "Allow in this chat" given on that card can settle the same call again.
 *
 * Two tiers:
 * - refuse: commands no card may offer (`refusedShellCommand`), settled unasked and logged with
 *   `decidedBy: { kind: 'floor' }`.
 * - ask: the tool's own reasons whose code is in FLOOR_CODES and that the tool says stop Full
 *   access. The shell computes the shell-only items below with `shellFloorReasons`.
 *
 * Must stay in sync with: shellTools.ts (which reasons stop which mode), rules.ts (`floorRefuses`,
 * the protected-path floor inside the rule set itself) and subject.ts (`everySessionRules`).
 */

/** Reason codes that are floor items whenever a tool reports them as stopping Full access. */
const FLOOR_CODES: ReadonlySet<ApprovalReasonCode> = new Set<ApprovalReasonCode>([
  'irreversible',
  'protected-location',
  'settings-write-unfollowable',
  'protected-unresolved',
  'wsl-distro-outside-project',
  'wsl-unnamed-distro',
  'wsl-system-distro',
  'wsl-management',
  'delete-outside-folders',
  'git-clean',
  'publish',
  'force-push',
  'remote-delete',
  'credential-outbound',
  'credential-write',
  'environment-dump',
]);

/** Whether a reason code is a floor item: an ask no saved rule or mode can settle. */
export const isFloorCode = (code: ApprovalReasonCode): boolean => FLOOR_CODES.has(code);

export const IRREVERSIBLE_REASON = 'It cannot be undone, so it is asked every time.';
export const FLOOR_ASK_PREFIX = 'Asked in every approval mode because:';

export type FloorVerdict =
  | { kind: 'clear' }
  | { kind: 'refuse'; reason: string }
  /** `stops` is never empty. */
  | { kind: 'ask'; stops: readonly CodedReason[] };

const CLEAR: FloorVerdict = { kind: 'clear' };

/**
 * Whether the floor holds this call. `prompt` is what the tool's `approval()` returned, or undefined
 * when the tool does not ask; `shellCommand` is the command text of a shell tool call.
 */
export function hardFloor(prompt: ApprovalPrompt | undefined, shellCommand?: string): FloorVerdict {
  const refused = shellCommand === undefined ? null : refusedShellCommand(shellCommand);
  if (refused) return { kind: 'refuse', reason: `This command ${refused}.` };
  if (!prompt) return CLEAR;
  const stops = floorStops(prompt);
  return stops.length > 0 ? { kind: 'ask', stops } : CLEAR;
}

function floorStops(prompt: ApprovalPrompt): CodedReason[] {
  if (prompt.irreversible) return [['irreversible', IRREVERSIBLE_REASON]];
  const reasons = prompt.reasons ?? [];
  // A tool that does not say which of its reasons stop Full access means all of them, when it asks there.
  const stopping = prompt.stopCodes?.full ?? (prompt.askInFull ? (prompt.reasonCodes ?? []) : []);
  const stops: CodedReason[] = [];
  reasons.forEach((sentence, index) => {
    const code = prompt.reasonCodes?.[index];
    if (code && FLOOR_CODES.has(code) && stopping.includes(code)) stops.push([code, sentence]);
  });
  return stops;
}

/**
 * Commands refused before they are run, whatever the mode or the rules.
 *
 * Defence in depth, not the defence: a pattern list over shell text is easy to slip past. These are
 * here because a user skimming an approval card should never be one tired click away from `sudo`
 * or a fork bomb. The shell tools check it again at run time.
 */
const REFUSED: readonly { pattern: RegExp; reason: string }[] = [
  { pattern: /\bsudo\b/i, reason: 'runs with elevated privileges' },
  { pattern: /\bsu\s+(-|root)\b/i, reason: 'switches to the root user' },
  { pattern: /\brm\s+-[a-z]*r[a-z]*f[a-z]*\s+\/(\s|$)/i, reason: 'recursively force-deletes a root path' },
  { pattern: /\brm\s+-[a-z]*f[a-z]*r[a-z]*\s+\/(\s|$)/i, reason: 'recursively force-deletes a root path' },
  { pattern: /--no-preserve-root/i, reason: 'disables the root delete guard' },
  { pattern: /\bmkfs\b/i, reason: 'formats a filesystem' },
  { pattern: /\bfdisk\b/i, reason: 'repartitions a disk' },
  { pattern: /\bdd\s+[^|;]*\bof=\/dev\//i, reason: 'writes directly to a device' },
  { pattern: /\b(nc|netcat)\s+[^|;]*-e\s+\/bin\/(ba)?sh/i, reason: 'opens a reverse shell' },
  { pattern: /\b(curl|wget)\b[^|;]*\|\s*(sudo\s+)?(ba)?sh/i, reason: 'pipes a remote script into a shell' },
  { pattern: /:\(\)\s*\{\s*:\|:&\s*\}\s*;/, reason: 'is a fork bomb' },
  { pattern: /\bLD_PRELOAD\s*=/i, reason: 'injects a library into every process' },
  { pattern: /\bkill\s+-9\s+-?1\b/, reason: 'kills every process' },
  { pattern: /\b(shutdown|reboot|halt)\b/i, reason: 'shuts the machine down' },
];

/** Why a shell command is refused outright, or null. */
export function refusedShellCommand(command: string): string | null {
  return REFUSED.find(entry => entry.pattern.test(command))?.reason ?? null;
}

/** The facts about one shell command the floor reads; see ShellScan / ShellCommand in shellScan.ts. */
export type ShellFloorFacts = {
  commands: readonly {
    /** The command as matched by rules (`ShellCommand.words`). */
    words: string;
    /** This part deletes recursively or forcefully, and names or runs in a folder outside the granted ones. */
    deletesOutside?: true;
    /** A `git push` target the scan read, when this part pushes. */
    push?: { destinations: readonly string[]; force: boolean };
  }[];
  /** `.env` files the script reads. */
  envFiles: readonly string[];
  /** Why the script can send data off this computer; empty when it cannot. */
  outbound: readonly string[];
  /** Files the script writes. */
  writes: readonly string[];
};

/**
 * The shell-only floor items, as reasons the shell reports as stopping every mode. Each part is
 * read on its own words, so `npm test && npm publish` is held for the publish.
 */
export function shellFloorReasons(facts: ShellFloorFacts): CodedReason[] {
  const reasons: CodedReason[] = [];
  const add = (code: ApprovalReasonCode, sentence: string): void => {
    if (!reasons.some(([existing]) => existing === code)) reasons.push([code, sentence]);
  };
  if (facts.commands.some(command => command.deletesOutside)) {
    add(
      'delete-outside-folders',
      'Deletes files recursively or forcefully where it may reach outside the shared folders, which cannot be undone.'
    );
  }
  if (facts.envFiles.length > 0 && facts.outbound.length > 0) {
    add('credential-outbound', 'Reads a .env file in a command that can also send data off this computer.');
  }
  if (facts.writes.some(isCredentialFile)) {
    add('credential-write', 'Writes a .env file, which usually holds secrets.');
  }
  for (const command of facts.commands) {
    const { words, wrapped } = commandWords(command.words);
    if (isGitClean(words)) add('git-clean', 'Runs git clean, which deletes untracked files for good.');
    if (publishes(words)) add('publish', 'Publishes a package or a release, which others can install at once.');
    if (deletesRemotely(words)) add('remote-delete', 'Deletes something on a remote service, which cannot be undone.');
    if (forcesSharedBranch(command.push, words)) {
      add('force-push', 'Force-pushes to a default or unnamed branch, which can overwrite work others share.');
    }
    if (dumpsEnvironment(words, wrapped)) add('environment-dump', 'Prints the whole environment, secrets included.');
  }
  return reasons;
}

/** A redirect operator on its own (`>`, `2>>`, `&>`), whose target is the next word. */
const REDIRECT_OPERATOR = /^(\d*|&)(>>?|<|>&|<&)$/;
/** A redirect with its target attached (`>out.txt`, `2>/dev/null`). */
const ATTACHED_REDIRECT = /^(\d*|&)(>>?|<|>&|<&)\S/;

/**
 * The command words as run: redirects and leading `VAR=value` assignments dropped, wrappers such as
 * `nice`, `timeout 60` and `env X=1` stepped past (the scan's own reading), quotes stripped.
 */
function commandWords(text: string): { words: string[]; wrapped: string[] } {
  const tokens = text
    .trim()
    .split(/\s+/)
    .filter(word => word.length > 0);
  const kept: string[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    if (REDIRECT_OPERATOR.test(tokens[index])) index += 1;
    else if (!ATTACHED_REDIRECT.test(tokens[index])) kept.push(tokens[index]);
  }
  let start = 0;
  while (start < kept.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(kept[start])) start += 1;
  const wrapped = kept.slice(start).map(unquoted);
  const rest = withoutWrappers(kept.slice(start)).map(unquoted);
  if (rest.length > 0) rest[0] = basename(rest[0]);
  let words = rest;
  // A runner may launch another (`npx pnpm exec ...`); a few steps cover any real chain.
  for (let depth = 0; depth < 3; depth += 1) {
    const launched = launchedCommand(words);
    if (launched === null) break;
    words = launched;
  }
  return { words, wrapped };
}

const PACKAGE_RUNNERS = new Set(['npx', 'pnpx', 'bunx']);
const RUNNER_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);
const RUN_SUBCOMMANDS = new Set(['exec', 'dlx', 'x']);

/**
 * The words of the tool a package runner launches, or null when `words` is not a runner call:
 * `npx -y changeset publish`, `npx -p pkg tool`, `pnpm --filter app exec ...`, `npm exec -- npm publish`.
 */
function launchedCommand(words: readonly string[]): string[] | null {
  const [program] = words;
  let index = 1;
  if (RUNNER_MANAGERS.has(program)) {
    while (index < words.length && words[index].startsWith('-')) {
      index += VALUED_PACKAGE_OPTIONS.has(words[index]) ? 2 : 1;
    }
    if (!RUN_SUBCOMMANDS.has(words[index] ?? '')) return null;
    index += 1;
  } else if (!PACKAGE_RUNNERS.has(program)) {
    return null;
  }
  while (index < words.length && words[index].startsWith('-')) {
    if (words[index] === '--') {
      index += 1;
      break;
    }
    index += VALUED_RUNNER_OPTIONS.has(words[index]) ? 2 : 1;
  }
  return index < words.length ? [basename(words[index]), ...words.slice(index + 1)] : null;
}

const unquoted = (word: string): string => word.replace(/^(['"])(.*)\1$/, '$2');

/** Arguments that are not options, minus the values of the `valued` options before them. */
function operands(words: readonly string[], valued: ReadonlySet<string> = new Set()): string[] {
  const out: string[] = [];
  for (let index = 1; index < words.length; index += 1) {
    if (valued.has(words[index])) index += 1;
    else if (!words[index].startsWith('-')) out.push(words[index]);
  }
  return out;
}

function isCredentialFile(path: string): boolean {
  const name = basename(path);
  return /^\.env(\..+)?$/.test(name) && !/\.(example|sample|template|dist)$/.test(name);
}

const GIT_INFO_OPTIONS: ReadonlySet<string> = new Set(['-h', '--help', '-v', '--version']);

function gitSubcommandIndex(words: readonly string[]): number {
  if (words[0] !== 'git') return -1;
  // Global options with a value of their own; the subcommand is the first other non-option word.
  const valued = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path']);
  for (let index = 1; index < words.length; index += 1) {
    // git prints help or its version for these and runs no subcommand.
    if (GIT_INFO_OPTIONS.has(words[index])) return -1;
    if (valued.has(words[index])) index += 1;
    else if (!words[index].startsWith('-')) return index;
  }
  return -1;
}

function isGitClean(words: readonly string[]): boolean {
  const index = gitSubcommandIndex(words);
  if (index < 0 || words[index] !== 'clean') return false;
  return !words.slice(index + 1).some(word => word === '-n' || word === '--dry-run' || /^-[a-z]*n/.test(word));
}

const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun', 'changeset', 'lerna', 'poetry', 'uv', 'cargo']);
/** Package-manager options that take the next word as their value. */
const VALUED_PACKAGE_OPTIONS: ReadonlySet<string> = new Set([
  '--filter',
  '-F',
  '--workspace',
  '-w',
  '--cwd',
  '-C',
  '--dir',
  '--prefix',
]);
/** Package-runner options that take the next word as their value (`npx -p pkg tool`). */
const VALUED_RUNNER_OPTIONS: ReadonlySet<string> = new Set([...VALUED_PACKAGE_OPTIONS, '-p', '--package']);
function publishes(words: readonly string[]): boolean {
  const [program] = words;
  const args = operands(words);
  if (words.includes('--dry-run')) return false;
  if (PACKAGE_MANAGERS.has(program)) {
    const [first, second] = operands(words, VALUED_PACKAGE_OPTIONS);
    // `yarn npm publish` runs npm's publish through yarn.
    return first === 'publish' || (first === 'npm' && second === 'publish');
  }
  if (program === 'gem') return args[0] === 'push';
  if (program === 'twine') return args[0] === 'upload';
  if (program === 'dotnet') return args[0] === 'nuget' && args[1] === 'push';
  if (program === 'docker' || program === 'podman')
    return args[0] === 'push' || args.slice(0, 2).join(' ') === 'image push';
  if (program === 'gh') return args[0] === 'release' && (args[1] === 'create' || args[1] === 'upload');
  return false;
}

/** The `-X`/`--method` value of a `gh api` call, upper-cased. */
function ghApiMethod(words: readonly string[]): string | null {
  for (let index = 1; index < words.length; index += 1) {
    const word = words[index];
    if (word === '-X' || word === '--method') return (words[index + 1] ?? '').toUpperCase();
    const joined = /^(?:-X|--method=)(.+)$/.exec(word);
    if (joined) return joined[1].toUpperCase();
  }
  return null;
}

const CLOUD_DELETE = /^(delete|delete-.+|remove-.+|terminate-.+|deregister-.+|destroy|rm|rb|uninstall)$/;

/** Global options that take the next word as their value, so a value is not read as the service or verb. */
const VALUED_CLOUD_OPTIONS: Readonly<Record<string, ReadonlySet<string>>> = {
  aws: new Set(['--profile', '--region', '--endpoint-url', '--output', '--query', '--ca-bundle', '--color']),
  kubectl: new Set(['-n', '--namespace', '--context', '--kubeconfig', '--cluster', '--user', '-s', '--server']),
  helm: new Set(['-n', '--namespace', '--kube-context', '--kubeconfig', '--kube-apiserver']),
};

function deletesRemotely(words: readonly string[]): boolean {
  const [program] = words;
  const args = operands(words, VALUED_CLOUD_OPTIONS[program]);
  switch (program) {
    case 'gh':
      if (args[0] === 'api') return ghApiMethod(words) === 'DELETE';
      return args[1] === 'delete' && ['repo', 'release', 'secret', 'variable', 'environment'].includes(args[0] ?? '');
    case 'git': {
      const index = gitSubcommandIndex(words);
      if (index < 0 || words[index] !== 'push') return false;
      const rest = words.slice(index + 1);
      // `--delete`, `-d`, `--mirror` and `--prune` (which drop remote refs), or an empty source (`:branch`).
      return rest.some(word => ['--delete', '-d', '--mirror', '--prune'].includes(word) || /^:[^:]/.test(word));
    }
    case 'aws':
      // `aws <service> <operation>`; `aws s3 sync --delete` removes what the source lacks.
      return CLOUD_DELETE.test(args[1] ?? '') || (args[0] === 's3' && args[1] === 'sync' && words.includes('--delete'));
    case 'kubectl':
    case 'helm':
      // The verb comes first; a resource named `delete-me` is not a delete.
      return args.slice(0, 2).some(word => word === 'delete' || word === 'uninstall');
    case 'gcloud':
    case 'gsutil':
    case 'az':
    case 'doctl':
    case 'flyctl':
    case 'fly':
      // The verb follows a group or two (`gcloud compute instances delete vm-1`).
      return args.slice(0, 4).some(word => CLOUD_DELETE.test(word));
    case 'terraform':
    case 'tofu':
    case 'pulumi':
      return args[0] === 'destroy' || (args[0] === 'apply' && words.includes('-destroy'));
    default:
      return false;
  }
}

/** Branches a force push may not overwrite unasked. The remote's real default is not read; these are the usual ones. */
const SHARED_BRANCHES = /^(main|master|trunk|develop|development|production|release(\/.*)?)$/;
const FORCE_OPTION = /^(-f|--force|--force-with-lease(=.*)?|--force-if-includes|-[a-z]*f[a-z]*)$/;

/**
 * A forced push whose destinations are not all plainly named branches the agent may rewrite: a
 * default-like branch, a pattern, a qualified ref, HEAD, a word filled at run time, or no destination
 * at all (git then picks one the scan cannot see). `push` is the target the scan read, when it read one.
 */
function forcesSharedBranch(
  push: { destinations: readonly string[]; force: boolean } | undefined,
  words: readonly string[]
): boolean {
  const index = gitSubcommandIndex(words);
  if (index < 0 || words[index] !== 'push') return false;
  const rest = words.slice(index + 1);
  // `+ref` forces that ref even without a force option.
  const forced = push?.force === true || rest.some(word => FORCE_OPTION.test(word) || /^\+[^+]/.test(word));
  if (!forced) return false;
  // The words' own refspecs when the scan read no target: `<remote> <src>:<dst>` or `<remote> <branch>`.
  const destinations =
    push?.destinations ??
    operands(['git', ...rest])
      .slice(1)
      .map(refspec => refspec.slice(refspec.indexOf(':') + 1));
  if (destinations.length === 0) return true;
  return destinations.some(destination => {
    const branch = destination.replace(/^\+/, '').replace(/^refs\/heads\//, '');
    return (
      branch === '' ||
      branch === '@' ||
      branch === 'HEAD' ||
      branch.includes('*') ||
      // A word the shell fills at run time may name any branch.
      /[$`]/.test(branch) ||
      /^(refs|heads|remotes|tags)\//.test(branch) ||
      SHARED_BRANCHES.test(branch)
    );
  });
}

/**
 * A command that prints every variable: `env`, `printenv`, `export`, `set` or `declare -x` with no
 * name to narrow it. `wrapped` is the words before wrappers were stepped past, since a bare `env`
 * (or `nice env`) is itself the wrapper.
 */
function dumpsEnvironment(words: readonly string[], wrapped: readonly string[]): boolean {
  if (words.length === 0) return wrapped.some(word => basename(word) === 'env');
  const [program, ...args] = words;
  const optionsOnly = args.every(word => word.startsWith('-'));
  if (program === 'env' || program === 'printenv') return optionsOnly;
  if (program === 'export' || program === 'declare' || program === 'typeset') return optionsOnly;
  if (program === 'set') return args.length === 0;
  return false;
}
