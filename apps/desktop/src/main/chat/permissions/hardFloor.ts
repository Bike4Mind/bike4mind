import { homedir } from 'node:os';
import { basename, isAbsolute, relative, resolve } from 'node:path';
import {
  commandWords,
  CONTAINER_CLIS,
  gitSubcommandIndex,
  operands,
  VALUED_GH_OPTIONS,
  VALUED_PACKAGE_OPTIONS,
} from './commandWords';
import { ghApiActions } from './ghApi';
import type { ApprovalPrompt } from '../tools/types';
import { WSL_REPORTS, WSL_RUNS } from '../tools/shellScan';
import {
  nestedScript,
  quotedShellParts,
  shellWords,
  unquotedWords,
  unreadShellParts,
  withoutQuotes,
  type UnquotedWord,
} from './shellText';
import type { ApprovalReasonCode, CodedReason } from './approvalReasons';

/**
 * The hard floor: the short list of irreversible and protected actions that no approval mode lets
 * through unasked, Full access included, and that no saved allow rule or prefix allowance covers.
 * A command Desktop cannot check (unfollowable, unparsed, an unlisted git form) is not a floor item
 * unless it may reach a protected location: it asks in Ask and Full access through the tool's own
 * `askInFull` and runs in Approve for me (criticalAsks.ts), and the user's rules may cover it.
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
  'redirect-arguments',
  'protected-unresolved',
  'scan-unfinished',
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
  'pr-merge',
  'volume-delete',
  'api-unreadable',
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
    /**
     * The command as matched by rules (`ShellCommand.words`), or, for a command the scan could not read,
     * its words already split so a quoted word stays whole (shellText.ts shellWords).
     */
    words: string | readonly string[];
    /** The part as written, quotes kept, when `words` has them removed. */
    source?: string;
    /** This part deletes recursively or forcefully, and names or runs in a folder outside the granted ones. */
    deletesOutside?: true;
    /** A `git push` target the scan read, when this part pushes. */
    push?: { destinations: readonly string[]; force: boolean };
  }[];
  /** The whole script as written; the parts above may have lost a line continuation inside a word. */
  script?: string;
  /** `.env` files the script reads. */
  envFiles: readonly string[];
  /** Why the script can send data off this computer; empty when it cannot. */
  outbound: readonly string[];
  /** Files the script writes. */
  writes: readonly string[];
};

const ENVIRONMENT_DUMP_REASON = 'Prints the whole environment, secrets included.';

/**
 * The shell-only floor items, as reasons the shell reports as stopping every mode. Each part is
 * read on its own words, so `npm test && npm publish` is held for the publish.
 */
export function shellFloorReasons(facts: ShellFloorFacts, depth = 0): CodedReason[] {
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
  for (const command of [...facts.commands, ...continuedParts(facts.script ?? '')]) {
    // The scan's text is either the source with its quotes or a coverable command's unquoted words joined,
    // so a string is read both split on whitespace and quote-aware (`git -c "x=a b" push`): a false hit only asks.
    const tokens =
      typeof command.words === 'string'
        ? [command.words.trim().split(/\s+/), shellWords(command.words)]
        : [command.words];
    for (const written of tokens) {
      const { words, wrapped, invoked, literal } = commandWords(written);
      const apiActions = ghApiActions(words, written);
      if (isGitClean(words)) add('git-clean', 'Runs git clean, which deletes untracked files for good.');
      if (publishes(words) || apiActions.some(action => action.kind === 'publish')) {
        add('publish', 'Publishes a package or a release, which others can install at once.');
      }
      if (deletesRemotely(words) || apiActions.some(action => action.kind === 'remote-delete'))
        add('remote-delete', 'Deletes something on a remote service, which cannot be undone.');
      const source = command.source ?? (typeof command.words === 'string' ? command.words : '');
      const forcesRef = apiActions.some(
        action => action.kind === 'force-ref' && (action.branch === null || mayBeSharedBranch(action.branch))
      );
      if (forcesRef || forcesSharedBranch(command.push, words, source)) {
        add('force-push', 'Force-pushes to a default or unnamed branch, which can overwrite work others share.');
      }
      if (dumpsEnvironment(words, wrapped, invoked[0] === words[0] ? literal.slice(1) : words.slice(1), source))
        add('environment-dump', ENVIRONMENT_DUMP_REASON);
      if (mergesPullRequest(words) || apiActions.some(action => action.kind === 'pr-merge'))
        add('pr-merge', 'Merges a pull request into a branch others share.');
      if (apiActions.some(action => action.kind === 'unread')) {
        add('api-unreadable', 'Writes through gh api in a way that cannot be read, so what it changes is not known.');
      }
      if (deletesContainerData(words)) {
        add('volume-delete', 'Deletes container volumes, whose data cannot be brought back.');
      }
      // `eval "npm publish"` and `sh -c 'git clean -fdx'` run their argument as a script: read it the same way.
      const nested = depth < MAX_NESTING ? nestedScript(words) : null;
      if (nested) {
        const commands = unreadShellParts(nested).map(part => ({ words: shellWords(part), source: part }));
        for (const [code, sentence] of shellFloorReasons(
          { commands, envFiles: [], outbound: [], writes: [] },
          depth + 1
        )) {
          add(code, sentence);
        }
      }
    }
  }
  if (filterReadsEnvironment(facts.script ?? '')) add('environment-dump', ENVIRONMENT_DUMP_REASON);
  return reasons;
}

/** Stands in for a line continuation while the text is split, which would otherwise break the word it joins. */
const CONTINUATION = '\u0001';

/** The text parts of a script holding a line continuation, each with its continuations kept. */
function continuedParts(script: string): ShellFloorFacts['commands'] {
  if (!/\\\r?\n/.test(script)) return [];
  const text = script.replace(/\\\r?\n/g, CONTINUATION);
  // The scan loses a word joined across lines, so that word is also read with its quoted separators kept.
  const joinsWord = /\S\\\r?\n\S/.test(script);
  return [...unreadShellParts(text), ...(joinsWord ? quotedShellParts(text) : [])]
    .map(part => part.replaceAll(CONTINUATION, '\\\n'))
    .map(part => ({ words: shellWords(part), source: part }));
}

/** How many `eval` or `sh -c` layers the floor reads into; a real chain is one or two deep. */
const MAX_NESTING = 3;

/** Programs whose plain use sends data off this computer, for a command the scan could not read. */
const NETWORK_PROGRAMS: ReadonlySet<string> = new Set([
  'curl',
  'wget',
  'nc',
  'ncat',
  'netcat',
  'socat',
  'ssh',
  'scp',
  'sftp',
  'rsync',
  'ftp',
  'telnet',
  'http',
  'https',
  'xh',
]);

/** A redirect or `tee` and the file it writes (`> .env`, `>>.env.local`, `tee -a .env`). */
const WRITE_TARGET = /(?:\d*>>?|\btee(?:\s+-a)?)\s*([^\s;|&<>()]+)/g;
/** A `.env` file named anywhere in the text. */
const ENV_NAME = /(?:^|[\s"'=/<>])(\.env(?:\.[\w.-]+)?)(?=$|[\s"';|&)])/g;

/** Where a command the scan could not read runs, to place what it deletes. */
export type UnreadPlace = { roots: readonly string[]; cwd: string };

/**
 * The floor items a command the scan could not read names in its text, so the floor holds without the scan
 * (a command padded past the scan's limit, or one that does not parse). It reads more widely than the scan:
 * a false hit only asks, on a command that already could not be checked.
 */
export function unreadShellFloor(command: string, place: UnreadPlace): CodedReason[] {
  const parts = unreadShellParts(command);
  const partWords = parts.map(shellWords);
  const programs = partWords.map(words => commandWords(words).words);
  const reasons = shellFloorReasons({
    script: command,
    commands: partWords.map((words, index) => ({
      words,
      source: parts[index],
      ...(deletesOutsideByText(programs[index], place) ? { deletesOutside: true as const } : {}),
    })),
    envFiles: [...command.matchAll(ENV_NAME)].map(match => match[1]).filter(isCredentialFile),
    outbound: programs.map(words => words[0] ?? '').filter(program => NETWORK_PROGRAMS.has(program)),
    writes: [...withoutQuotes(command).matchAll(WRITE_TARGET)].map(match => match[1]),
  });
  // Read on the raw words: the scan's wrapper list steps past `wsl` to the command it runs.
  const rawWords = partWords.map(words => words.filter(word => !/^[A-Za-z_]\w*=/.test(word)));
  if (rawWords.some(managesWsl) && !reasons.some(([code]) => code === 'wsl-management')) {
    reasons.push(['wsl-management', 'Runs a wsl option that manages WSL itself, such as --unregister or --shutdown.']);
  }
  // The text cannot place a named distro against the project's folders, so any wsl run asks like an unnamed one.
  const runs = rawWords.filter(runsInWsl);
  if (runs.length > 0 && !reasons.some(([code]) => code.startsWith('wsl-'))) {
    reasons.push(
      runs.some(startsSystemDistro)
        ? ['wsl-system-distro', 'Runs wsl in the WSL system distro, which no project folder is in.']
        : [
            'wsl-unnamed-distro',
            'Runs wsl in a distro it does not name, which may be one this project has no folder in.',
          ]
    );
  }
  return reasons;
}

/** `rm -r` or `rm -f` naming a path outside the shared folders, or one the text cannot place (`$DIR`, a glob). */
function deletesOutsideByText(words: readonly string[], place: UnreadPlace): boolean {
  if (words[0] !== 'rm') return false;
  const forceful = words
    .slice(1)
    .some(word => /^-[a-zA-Z]*[rRf]/.test(word) || word === '--recursive' || word === '--force');
  if (!forceful) return false;
  return words
    .slice(1)
    .filter(word => !word.startsWith('-'))
    .some(target => {
      if (/[$*?[{`]/.test(target)) return true;
      const absolute = target.startsWith('~')
        ? resolve(homedir(), target.slice(1).replace(/^\//, ''))
        : resolve(place.cwd, target);
      return !place.roots.some(root => {
        const inside = relative(root, absolute);
        return inside === '' || (!inside.startsWith('..') && !isAbsolute(inside));
      });
    });
}

/** `wslconfig`, or `wsl` with an option of its own that is not one of those that run a command in a distro. */
function managesWsl(words: readonly string[]): boolean {
  const program = (words[0] ?? '').toLowerCase().replace(/\.exe$/, '');
  if (program === 'wslconfig') return true;
  if (program !== 'wsl' || WSL_REPORTS.has(words[1] ?? '')) return false;
  for (let index = 1; index < words.length; index += 1) {
    const word = words[index];
    if (word === '--' || !word.startsWith('-')) return false;
    const [name, value] = word.replace(/^-+/, '').split('=', 2);
    if (!WSL_RUNS.has(name)) return true;
    if (name === 'e' || name === 'exec') return false;
    if (value === undefined && name !== 'system') index += 1;
  }
  return false;
}

/** `wsl` that starts a distro, so not `wsl --list` or an option that manages WSL itself. */
function runsInWsl(words: readonly string[]): boolean {
  const program = (words[0] ?? '').toLowerCase().replace(/\.exe$/, '');
  return program === 'wsl' && !WSL_REPORTS.has(words[1] ?? '') && !managesWsl(words);
}

function startsSystemDistro(words: readonly string[]): boolean {
  return words.slice(1).some(word => word === '--system');
}

function isCredentialFile(path: string): boolean {
  const name = basename(path);
  return /^\.env(\..+)?$/.test(name) && !/\.(example|sample|template|dist)$/.test(name);
}

function isGitClean(words: readonly string[]): boolean {
  const index = gitSubcommandIndex(words);
  if (index < 0 || words[index] !== 'clean') return false;
  return !words.slice(index + 1).some(word => word === '-n' || word === '--dry-run' || /^-[a-z]*n/.test(word));
}

const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun', 'changeset', 'lerna', 'poetry', 'uv', 'cargo']);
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

/** `gh pr merge` or `glab mr merge`, not just its help. */
function mergesPullRequest(words: readonly string[]): boolean {
  const [program] = words;
  if (words.includes('--help') || words.includes('-h')) return false;
  if (program === 'gh') return operands(words, VALUED_GH_OPTIONS).slice(0, 2).join(' ') === 'pr merge';
  if (program === 'glab') return operands(words, VALUED_GH_OPTIONS).slice(0, 2).join(' ') === 'mr merge';
  return false;
}

/** `docker volume rm|prune`, or a `system prune` that takes the volumes with it. */
function deletesContainerData(words: readonly string[]): boolean {
  if (!CONTAINER_CLIS.has(words[0])) return false;
  const [group, verb] = operands(words);
  if (group === 'volume') return verb === 'rm' || verb === 'remove' || verb === 'prune';
  return group === 'system' && verb === 'prune' && words.includes('--volumes');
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
 * Whether bash may turn a word into other words: braces, a pattern, a leading `~`, `$` or a backtick left
 * unquoted. Deliberately wider than bash (`{}` stays as written): a false hit only asks.
 */
const bashMayRewrite = (unquoted: string): boolean => /[{}*?[$`]/.test(unquoted) || /(^\+?|:)~/.test(unquoted);

/** A variable or substitution that may yield `+ref` or a force option: `$e+main`, `+$b`, `-$f`, `${x:-+main}`. */
const variableCarriesSign = ({ value, unquoted }: UnquotedWord): boolean =>
  /[$`]/.test(unquoted) && (value.includes('+') || /^[-+]+[$`]/.test(value));

/**
 * A `git push` with a word bash does not pass on as written (the `push` word and options included): it
 * may force a default branch whatever the text shows.
 */
function pushesUnreadably(written: readonly UnquotedWord[]): boolean {
  const program = commandWords(written.map(word => word.value)).words;
  const subcommand = gitSubcommandIndex(program);
  if (subcommand < 0) return false;
  const start = written.length - program.length;
  const name = written[start + subcommand];
  if (!name) return false;
  // A brace or `$'...'` subcommand may still turn into `push`.
  const mayBePush = name.value === 'push' || (name.unreadable && /[{$]/.test(name.value));
  return (
    mayBePush &&
    (written.slice(start + 1).some(word => word.unreadable) ||
      written.slice(start + subcommand + 1).some(variableCarriesSign))
  );
}

/**
 * A forced push whose destinations are not all plainly named branches the agent may rewrite: a
 * default-like branch, a pattern, a qualified ref, HEAD, a word filled at run time, or no destination
 * at all (git then picks one the scan cannot see), or any argument bash may rewrite (`source` keeps the
 * quoting that tells). Unforced, only a word that cannot be read as written holds it. `push` is the target
 * the scan read, when it read one.
 */
function forcesSharedBranch(
  push: { destinations: readonly string[]; force: boolean } | undefined,
  words: readonly string[],
  source: string
): boolean {
  const written = unquotedWords(source);
  if (pushesUnreadably(written)) return true;
  const index = gitSubcommandIndex(words);
  if (index < 0 || words[index] !== 'push') return false;
  const rest = words.slice(index + 1);
  const pushAt = written.findIndex(word => word.value === 'push');
  const rewritten = pushAt < 0 ? [] : written.slice(pushAt + 1).filter(word => bashMayRewrite(word.unquoted));
  // `+ref` forces that ref even without a force option.
  const forced = push?.force === true || rest.some(word => FORCE_OPTION.test(word) || /^\+[^+]/.test(word));
  if (!forced) return false;
  // A rewritten remote counts too: it can become extra refspecs.
  if (rewritten.some(word => !word.value.startsWith('-'))) return true;
  // The words' own refspecs when the scan read no target: `<remote> <src>:<dst>` or `<remote> <branch>`.
  const destinations =
    push?.destinations ??
    operands(['git', ...rest])
      .slice(1)
      .map(refspec => refspec.slice(refspec.indexOf(':') + 1));
  if (destinations.length === 0) return true;
  // Judged with shell quoting removed as well as by the scan's target.
  const asWritten = (pushAt < 0 ? [] : written.slice(pushAt + 1))
    .filter(word => !word.value.startsWith('-'))
    .slice(1)
    .map(word => word.value.slice(word.value.indexOf(':') + 1));
  return [...destinations, ...asWritten].some(mayBeSharedBranch);
}

function mayBeSharedBranch(destination: string): boolean {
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
}

/**
 * A command that prints every variable: `env`, `printenv`, `export`, `set` or `declare -x` with no
 * name to narrow it, or a jq filter (also gh's `--jq`) that reads the whole environment. `wrapped` is the words before wrappers were stepped past, since a bare `env`
 * (or `nice env`) is itself the wrapper.
 */
function dumpsEnvironment(
  words: readonly string[],
  wrapped: readonly string[],
  literalArgs: readonly string[],
  source: string
): boolean {
  if (words.length === 0) return wrapped.some(word => basename(word) === 'env');
  const [program, ...args] = words;
  const optionsOnly = args.every(word => word.startsWith('-'));
  if (program === 'env' || program === 'printenv') return optionsOnly;
  if (program === 'export' || program === 'declare' || program === 'typeset') return optionsOnly;
  if (program === 'set') return args.length === 0;
  if (program !== 'jq' && program !== 'gh') return false;
  const filters = program === 'jq' ? jqFilterWords : ghJqFilters;
  return [literalArgs, decodedArgs(source)].some(list => filters(list).some(readsEnvironment));
}

/**
 * Whether a jq or gh filter in `script` reads the environment, with its quotes read from the text itself. Only
 * filters are read this way: a comment or heredoc line is a part here too, and must not count as a command.
 */
function filterReadsEnvironment(script: string): boolean {
  return quotedShellParts(script.replace(/\\\r?\n/g, '\\\n')).some(part => {
    const { words, wrapped, invoked, literal } = commandWords(shellWords(part));
    if (words[0] !== 'jq' && words[0] !== 'gh') return false;
    return dumpsEnvironment(words, wrapped, invoked[0] === words[0] ? literal.slice(1) : words.slice(1), part);
  });
}

/**
 * The arguments of `source` with each word holding `$'...'` or `$"..."` marked by a trailing `$'`, which
 * `readsEnvironment` holds; empty when no word has one.
 */
function decodedArgs(source: string): string[] {
  const written = unquotedWords(source);
  if (!written.some(word => word.decoded)) return [];
  return commandWords(written.map(({ value, decoded }) => (decoded ? `${value}$'` : value))).words.slice(1);
}

/** jq's `env` builtin or `$ENV`, as a filter word; a `.env` field or an object key is not one. */
const JQ_ENVIRONMENT = /(?<![\w.$"'])(?:\$ENV|env)(?![\w:"'(])/;

/** A program file read from stdin cannot be inspected here, so `-f /dev/stdin` is held like an env read. */
const JQ_STDIN_PROGRAM = /^(?:-|\/dev\/stdin|\/dev\/fd\/\d+)$/;

/** A filter with an ANSI-C string (`$'env'`) anywhere in it is decoded by the shell, so any such filter is held. */
function readsEnvironment(filter: string): boolean {
  return JQ_ENVIRONMENT.test(withoutJqStrings(filter)) || /\$'|^\$"/.test(filter) || JQ_STDIN_PROGRAM.test(filter);
}

/**
 * A filter with the text of its string literals blanked, so `.name == "the env file"` is a comparison and not a
 * read of the environment. The code of a `\( ... )` interpolation is kept. A filter with a `#` outside a string (a
 * comment may hide a quote), or a string never closed, is returned as written, which can only hold more. The filter
 * is read as the shell passes it on or as written with one wrapping pair of single quotes; the other reading is
 * matched separately.
 */
function withoutJqStrings(filter: string): string {
  const code = filter.length > 1 && filter.startsWith("'") && filter.endsWith("'") ? filter.slice(1, -1) : filter;
  let result = '';
  let inString = false;
  // For each interpolation being read, how many of its own parentheses are open.
  const interpolations: number[] = [];
  for (let index = 0; index < code.length; index += 1) {
    const char = code[index] as string;
    if (inString && char === '\\') {
      index += 1;
      if (code[index] !== '(') continue;
      interpolations.push(0);
      inString = false;
      result += '(';
    } else if (char === '"') {
      inString = !inString;
      result += char;
    } else if (!inString) {
      if (char === '#') return filter;
      result += char;
      const last = interpolations.length - 1;
      if (last < 0) continue;
      if (char === '(') interpolations[last] += 1;
      else if (char === ')' && interpolations[last] > 0) interpolations[last] -= 1;
      else if (char === ')') {
        interpolations.pop();
        inString = true;
      }
    }
  }
  return inString || interpolations.length > 0 ? filter : result;
}

const JQ_FLAGS = new Set(
  '--null-input --raw-input --slurp --compact-output --raw-output --raw-output0 --join-output --ascii-output --sort-keys --color-output --monochrome-output --tab --unbuffered --stream --stream-errors --seq --exit-status --binary --args --jsonargs'.split(
    ' '
  )
);
const JQ_TWO_VALUES = new Set(['--arg', '--argjson', '--slurpfile', '--rawfile']);
const JQ_ONE_VALUE = new Set(['-L', '--indent']);

function programFromStdin(file: string | undefined): string[] {
  return file !== undefined && JQ_STDIN_PROGRAM.test(file) ? [file] : [];
}

/**
 * The words of a jq call that are its filter: the first word that is not an option or an option value. With
 * `-f` the filter is in a file and there is none to read, unless the file is stdin. An option this table does
 * not know makes every word a candidate, so a new option never hides a filter.
 */
function jqFilterWords(args: readonly string[]): string[] {
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index] as string;
    if (word === '--from-file' || word === '-f') return programFromStdin(args[index + 1]);
    if (JQ_TWO_VALUES.has(word)) index += 2;
    else if (JQ_ONE_VALUE.has(word)) index += 1;
    else if (JQ_FLAGS.has(word) || /^-L./.test(word)) continue;
    else if (/^-[nrRsCSMejabchV]+$/.test(word)) continue;
    else if (/^-[nrRsCSMejabchV]*f$/.test(word)) return programFromStdin(args[index + 1]);
    else if (word.startsWith('-') && word !== '-') return [...args];
    else return [word];
  }
  return [];
}

/** The values of gh's embedded jq option (`--jq f`, `--jq=f`, `-q f`, `-qf`). */
function ghJqFilters(args: readonly string[]): string[] {
  return args.flatMap((word, index) => {
    if (word === '--jq' || /^-[A-Za-z]*q$/.test(word)) return args.slice(index + 1, index + 2);
    if (word.startsWith('--jq=')) return [word.slice('--jq='.length)];
    if (/^-[A-Za-z]*q./.test(word) && !word.startsWith('--')) return [word.slice(word.indexOf('q') + 1)];
    return [];
  });
}
