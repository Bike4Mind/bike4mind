import type { ApprovalReasonCode } from './approvalReasons';
import { commandWords, gitSubcommandIndex, operands, VALUED_GH_OPTIONS } from './commandWords';
import type { FloorVerdict } from './hardFloor';
import { nestedScript, shellWords, unreadShellParts } from './shellText';

/**
 * Stated consent: an always-ask (hard-floor) shell call the user plainly asked for runs without a card,
 * as does one a saved allow rule names by its action. Deterministic and fail-closed: anything this file
 * cannot bind to one target leaves the floor card in place.
 *
 * Only these floor codes can be covered; every other floor item (protected places, credentials, deletes,
 * publish, ...) keeps asking whatever the user typed or saved. Refusals are decided before the floor
 * (hardFloor.ts) and are never reached here.
 */
export const CONSENTABLE_CODES: ReadonlySet<ApprovalReasonCode> = new Set<ApprovalReasonCode>([
  'pr-merge',
  'force-push',
]);

/** One always-ask action in a command, bound to the target it acts on. */
export type ConsentTarget =
  { code: 'pr-merge'; number: string; repo?: string } | { code: 'force-push'; remote: string; branch: string };

/** The latest turn's typed text, from `currentTurnTypedText` (typedUserText.ts). */
export type TypedTurn = { messageId: string; text: string };

/** What decideCall is told about a floor call: whether it runs, and on whose say-so. */
export type FloorCover =
  | { by: 'instructed'; codes: ApprovalReasonCode[]; targets: string[]; messageId: string }
  | { by: 'saved-rule'; codes: ApprovalReasonCode[]; rule: string };

/** A short, stable name for a target: what the log records and what a turn spends once. */
export function targetKey(target: ConsentTarget): string {
  return target.code === 'pr-merge'
    ? `pr-merge:${target.repo ? `${target.repo}#` : '#'}${target.number}`
    : `force-push:${target.remote}/${target.branch}`;
}

const GH_MERGE_FLAGS: ReadonlySet<string> = new Set([
  '--merge',
  '-m',
  '--squash',
  '-s',
  '--rebase',
  '-r',
  '--delete-branch',
  '-d',
  '--auto',
]);
/** Options of `gh pr merge` that take a value and change nothing about which PR is merged or how far. */
const GH_MERGE_VALUED: ReadonlySet<string> = new Set([
  '--match-head-commit',
  '--subject',
  '-t',
  '--body',
  '-b',
  '--repo',
  '-R',
]);
const PULL_URL = /^https?:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)\/?$/i;
const REPO_NAME = /^[\w.-]+\/[\w.-]+$/;

/** `gh pr merge <N|url>` with only the listed flags; null for any other form, `--admin` included. */
function prMergeTarget(words: readonly string[]): ConsentTarget | null {
  if (words[0] !== 'gh' || operands(words, VALUED_GH_OPTIONS).slice(0, 2).join(' ') !== 'pr merge') return null;
  let repo: string | undefined;
  const args: string[] = [];
  const start = words.indexOf('merge') + 1;
  if (words.slice(1, start).some(word => word.startsWith('-'))) return null;
  for (let index = start; index < words.length; index += 1) {
    const word = words[index];
    if (GH_MERGE_VALUED.has(word)) {
      const value = words[index + 1];
      if (value === undefined) return null;
      if (word === '--repo' || word === '-R') {
        if (!REPO_NAME.test(value)) return null;
        repo = value.toLowerCase();
      }
      index += 1;
    } else if (word.startsWith('-')) {
      if (!GH_MERGE_FLAGS.has(word)) return null;
    } else args.push(word);
  }
  if (args.length !== 1) return null;
  const [arg] = args;
  if (/^\d+$/.test(arg)) return { code: 'pr-merge', number: arg, ...(repo ? { repo } : {}) };
  const url = PULL_URL.exec(arg);
  if (!url) return null;
  const urlRepo = url[1].toLowerCase();
  if (repo && repo !== urlRepo) return null;
  return { code: 'pr-merge', number: url[2], repo: urlRepo };
}

const PUSH_FORCE = /^(-f|--force|--force-with-lease(=.*)?|--force-if-includes)$/;
const PUSH_FLAGS: ReadonlySet<string> = new Set(['-u', '--set-upstream', '-q', '--quiet', '-v', '--verbose']);
const BRANCH_NAME = /^[\w][\w./-]*$/;

/** `git push <force flag> <remote> <branch | HEAD:branch>`; null for any other form or more than one ref. */
function forcePushTarget(words: readonly string[]): ConsentTarget | null {
  const index = gitSubcommandIndex(words);
  if (index !== 1 || words[index] !== 'push') return null;
  let forced = false;
  const args: string[] = [];
  for (const word of words.slice(index + 1)) {
    if (PUSH_FORCE.test(word)) forced = true;
    else if (word.startsWith('-')) {
      if (!PUSH_FLAGS.has(word)) return null;
    } else args.push(word);
  }
  if (!forced || args.length !== 2) return null;
  const [remote, refspec] = args;
  const colon = refspec.indexOf(':');
  if (colon >= 0 && refspec.slice(0, colon) !== 'HEAD') return null;
  const branch = refspec.slice(colon + 1).replace(/^refs\/heads\//, '');
  if (!BRANCH_NAME.test(remote) || !BRANCH_NAME.test(branch) || branch === 'HEAD') return null;
  return { code: 'force-push', remote, branch };
}

/** A part that may merge a PR or force a push, read loosely: a false hit only leaves the card in place. */
function mayRaiseFloor(words: readonly string[]): boolean {
  if (words[0] === 'gh' || words[0] === 'glab') return words.includes('merge');
  const index = gitSubcommandIndex(words);
  return (
    index >= 0 &&
    words[index] === 'push' &&
    words.some(word => /^(-[a-z]*f[a-z]*|--force.*|--mirror|--all|--tags|--delete|-d)$/.test(word) || /^\+/.test(word))
  );
}

/** Programs that move the command elsewhere: a `cd` leaves the chat's folder, so a merge after it names another repo. */
const MOVES: ReadonlySet<string> = new Set(['cd', 'pushd', 'popd']);

/**
 * The always-ask actions in a shell command, each bound to its target, or null when any part that
 * may raise one cannot be bound: a nested script, a word the shell fills at run time, an assignment or a
 * wrapper in front of the program, a `cd`, or a form this file does not read.
 */
export function consentTargets(command: string): ConsentTarget[] | null {
  const targets: ConsentTarget[] = [];
  let moved = false;
  for (const part of unreadShellParts(command)) {
    const raw = shellWords(part);
    const { words } = commandWords(raw);
    if (words.length === 0) continue;
    if (MOVES.has(words[0])) moved = true;
    if (nestedScript(words) !== null || /[$`]/.test(part)) {
      if (/\b(merge|push)\b/i.test(part)) return null;
      continue;
    }
    if (!mayRaiseFloor(words)) continue;
    // The program must be the part's first word: `GH_REPO=x gh ...` and `env gh ...` change what it acts on.
    const target = moved || raw[0] !== words[0] ? null : (prMergeTarget(words) ?? forcePushTarget(words));
    if (!target) return null;
    targets.push(target);
  }
  return targets;
}

/** Words that make a sentence something other than a plain go-ahead. */
const HEDGE =
  /\b(don'?t|do not|doesn'?t|not|never|no|without|unless|if|when|whenever|once|after|before|until|wait|later|tomorrow|should|shall|maybe|whether|instead)\b|n't\b/i;
/** A request phrased as a question ("can you merge #12?") still asks for the action. */
const POLITE_REQUEST = /^\s*(please\s+)?(can|could|would|will)\s+you\b/i;
const MERGE_VERB = /\bmerge\b/i;
/** "merge it", "merge this PR": the pull request the chat is working on. */
const MERGE_THE_CHAT_PR = /\bmerge\s+(it|this|that|(this|that|the|my|our)\s+(pr|pull request))\b/i;
const PR_URLS = /https?:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/gi;
const PR_NUMBERS = /(?:#|\b(?:pr|pull request)\s*#?)(\d+)\b/gi;

function sentences(text: string): string[] {
  return text
    .split(/(?<=[.!?;])\s+|\n+/)
    .map(sentence => sentence.trim())
    .filter(sentence => sentence.length > 0);
}

/** A sentence that is a plain go-ahead: no negation, condition or hedge, and no question unless a polite request. */
function isGoAhead(sentence: string): boolean {
  if (HEDGE.test(sentence)) return false;
  return !sentence.includes('?') || (POLITE_REQUEST.test(sentence) && sentence.indexOf('?') === sentence.length - 1);
}

/** Where the merge runs: the chat's repository, and the pull request the app tracks for the chat there. */
export type ChatPlace = {
  /** `owner/name` of the chat folder's github.com origin, lowercased; null when it has none. */
  repo: string | null;
  /** The number of the chat's own tracked pull request in that repository; null when there is none. */
  trackedPr: string | null;
};

/**
 * Whether one sentence plainly asks to merge this pull request: a merge verb with exactly one PR number, this
 * one, or, with no number, "merge it" / "merge this PR" for the PR the app tracks for the chat.
 */
function asksToMerge(sentence: string, number: string, place: ChatPlace): boolean {
  if (!isGoAhead(sentence) || !MERGE_VERB.test(sentence)) return false;
  const urls = [...sentence.matchAll(PR_URLS)];
  // A URL must be of the chat's repository; the merge itself runs there.
  if (urls.some(([, repo]) => repo.toLowerCase() !== place.repo)) return false;
  const numbers = new Set([
    ...urls.map(([, , each]) => each),
    ...[...sentence.matchAll(PR_NUMBERS)].map(([, each]) => each),
  ]);
  if (numbers.size > 1) return false;
  if (numbers.size === 1) return numbers.has(number);
  return place.trackedPr === number && MERGE_THE_CHAT_PR.test(sentence);
}

/** Whether the user's text plainly asks to merge this pull request in the chat's repository. */
export function instructsMerge(text: string, number: string, place: ChatPlace): boolean {
  return sentences(text).some(sentence => asksToMerge(sentence, number, place));
}

/** The verb words a saved rule must spell out to cover a floor code: a rule naming only the program never does. */
const RULE_VERBS: Readonly<Record<'pr-merge' | 'force-push', (words: readonly string[]) => boolean>> = {
  'pr-merge': words => words[0] === 'gh' && words[1] === 'pr' && words[2] === 'merge',
  'force-push': words =>
    words[0] === 'git' && words[1] === 'push' && words.slice(2).some(word => PUSH_FORCE.test(word)),
};

/** The fixed words of a saved `Bash(...)` rule, without its trailing wildcard. */
function ruleWords(rule: string): string[] | null {
  const match = /^Bash\((.*)\)$/.exec(rule.trim());
  if (!match) return null;
  return match[1]
    .replace(/(:\*|\s*\*)$/, '')
    .split(/\s+/)
    .filter(word => word.length > 0);
}

export type FloorCoverInput = {
  floor: FloorVerdict;
  /** The shell command, when the call is one. */
  command: string | undefined;
  irreversible: boolean;
  /**
   * The saved allow rule that settles the call whole, if any (`PermissionRuleSet.evaluate`), and only when the
   * user saved it through the app: a rule read from a settings file a repository or the chat can write never counts.
   */
  allowRule: string | null;
  /** The latest turn's typed text; null when the turn was not opened by the user typing here. */
  turn: TypedTurn | null;
  /** The chat's repository and tracked pull request; an instruction needs the call to run there. */
  place: ChatPlace;
  /** Targets this turn's text already ran once (`targetKey`). */
  spent: ReadonlySet<string>;
};

/**
 * Whether a floor ask is covered by a saved rule that names its action, or by the user's latest typed turn
 * plainly asking to merge that pull request. Every floor stop of the call must be a consentable code, and
 * every target in the command must be covered; otherwise null and the card stays.
 */
export function floorCover(input: FloorCoverInput): FloorCover | null {
  const { floor, command } = input;
  if (floor.kind !== 'ask' || command === undefined || input.irreversible) return null;
  const codes = [...new Set(floor.stops.map(([code]) => code))];
  if (!codes.every(code => CONSENTABLE_CODES.has(code))) return null;
  const targets = consentTargets(command);
  if (!targets || targets.length === 0) return null;
  // The floor and this file must agree on what the command does.
  if (!codes.every(code => targets.some(target => target.code === code))) return null;
  if (input.allowRule) {
    const words = ruleWords(input.allowRule);
    if (words && codes.every(code => RULE_VERBS[code as 'pr-merge' | 'force-push'](words))) {
      return { by: 'saved-rule', codes, rule: input.allowRule };
    }
  }
  return instructedCover(input, targets, codes);
}

/** An instruction covers one PR merge in the chat's repository; a force-push needs a saved rule or the card. */
function instructedCover(
  input: FloorCoverInput,
  targets: readonly ConsentTarget[],
  codes: ApprovalReasonCode[]
): FloorCover | null {
  const { turn, place } = input;
  if (!turn || !place.repo || targets.length !== 1) return null;
  const [target] = targets;
  if (target.code !== 'pr-merge' || (target.repo !== undefined && target.repo !== place.repo)) return null;
  const key = targetKey({ code: 'pr-merge', number: target.number, repo: place.repo });
  if (input.spent.has(key)) return null;
  if (!instructsMerge(turn.text, target.number, place)) return null;
  return { by: 'instructed', codes, targets: [key], messageId: turn.messageId };
}
