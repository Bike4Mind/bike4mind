import type { ApprovalReasonCode } from './approvalReasons';
import { commandWords, gitSubcommandIndex, operands, VALUED_GH_OPTIONS } from './commandWords';
import type { CoveredParts } from './decide';
import { ghApiActions } from './ghApi';
import type { FloorVerdict } from './hardFloor';
import { nestedScript, SHELL_SEPARATORS, shellWords, unreadShellParts } from './shellText';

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
export type ConsentTarget = (
  { code: 'pr-merge'; number: string; repo?: string } | { code: 'force-push'; remote: string; branch: string }
) & {
  /** The command words of the part that does it, which a saved rule must cover. */
  words?: readonly string[];
};

/** The latest turn's typed text, from `currentTurnTypedText` (typedUserText.ts). */
/** `at` is when the message was accepted (ISO); what the call acts on must not have changed since. */
export type TypedTurn = { messageId: string; text: string; at: string };

/** What decideCall is told about a floor call: whether it runs, and on whose say-so. */
export type FloorCover = (
  | { by: 'instructed'; codes: ApprovalReasonCode[]; targets: string[]; messageId: string }
  | { by: 'saved-rule'; codes: ApprovalReasonCode[]; rule: string }
) & { parts: CoveredParts };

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
  if (words[0] === 'gh' || words[0] === 'glab') return words.includes('merge') || ghApiActions(words).length > 0;
  const index = gitSubcommandIndex(words);
  return (
    index >= 0 &&
    words[index] === 'push' &&
    words.some(word => /^(-[a-z]*f[a-z]*|--force.*|--mirror|--all|--tags|--delete|-d)$/.test(word) || /^\+/.test(word))
  );
}

/**
 * Whether bash may turn a floor part's text into other words after this read: braces, globs or a leading `~`
 * outside quotes, which can add flags or change the target. A backslash or an unterminated quote counts too,
 * as that is where reading quotes by hand goes wrong, and so does any character outside quotes other than printable
 * ASCII and tab, which this file may split on where bash does not. Text inside complete quotes reaches the program
 * as written.
 */
function expandsLater(part: string): boolean {
  if (part.includes('\\')) return true;
  let unquoted = '';
  for (let index = 0; index < part.length; index += 1) {
    const char = part[index];
    if (char !== "'" && char !== '"') {
      unquoted += char;
      continue;
    }
    const end = part.indexOf(char, index + 1);
    if (end < 0) return true;
    // An empty quoted span can pass an empty argument this file's word reader drops.
    if (end === index + 1) return true;
    // A placeholder keeps the quoted span part of its word, so `"x"[1]2` still reads as one globbed word.
    unquoted += 'q';
    index = end;
  }
  // Outside quotes only printable ASCII and tab: bash splits words on neither a non-breaking space nor a CR.
  if (/[^\t\x20-\x7e]/.test(unquoted)) return true;
  // A `#` that starts a word starts a comment, so what follows never reaches the program.
  return /[{}*?[\]]/.test(unquoted) || /(^|[\s=:])~/.test(unquoted) || /(^|\s)#/.test(unquoted);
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
  // Split before a line continuation is joined, so the backslash check sees it.
  for (const piece of command.split(SHELL_SEPARATORS)) {
    // unreadShellParts trims every kind of whitespace; bash drops only space, tab and newline around a word.
    const [part] = unreadShellParts(piece);
    if (part === undefined) continue;
    const asRun = piece.replace(/^[ \t\n]+|[ \t\n]+$/g, '');
    const raw = shellWords(part);
    const { words } = commandWords(raw);
    if (words.length === 0) continue;
    if (MOVES.has(words[0])) moved = true;
    if (nestedScript(words) !== null || /[$`]/.test(part)) {
      if (/\b(merge|push)\b/i.test(part)) return null;
      continue;
    }
    if (!mayRaiseFloor(words)) continue;
    if (expandsLater(asRun)) return null;
    // The program must be the part's first word: `GH_REPO=x gh ...` and `env gh ...` change what it acts on.
    const target = moved || raw[0] !== words[0] ? null : (prMergeTarget(words) ?? forcePushTarget(words));
    if (!target) return null;
    targets.push({ ...target, words });
  }
  return targets;
}

/** Words that make a sentence something other than a plain go-ahead. */
const HEDGE =
  /\b(don'?t|do not|doesn'?t|not|never|no|without|unless|if|when|whenever|once|after|before|until|wait|stop|cancel|nope|hold|actually|later|tomorrow|should|shall|maybe|whether|instead)\b|n't\b/i;
/** A request phrased as a question ("can you merge #12?") still asks for the action. */
const POLITE_REQUEST = /^\s*(please\s+)?(can|could|would|will)\s+you\b/i;
/** What may stand before the target of a merge sentence: an optional lead-in and the merge verb, from fixed lists. */
const MERGE_LEAD = [
  '^',
  '(?:(?:ok(?:ay)?|yes|yep|sure|lgtm|looks good|great|thanks|now|then|and|please|go ahead)[,\\s]+)*',
  '(?:(?:can|could|would|will) you\\s+(?:please\\s+)?)?',
  '(?:go ahead and\\s+)?',
  '(?:(?:squash|rebase)(?:\\s+and)?\\s+)?',
  'merge\\s+',
].join('');
const MERGE_TAIL_WORDS = 'now|please|with (?:a )?(?:squash|rebase|merge commit)';

/**
 * The one shape of sentence taken as an instruction to merge one pull request: the lead-in, one target and an
 * optional short tail. A sentence that only mentions a merge ("explain the merge conflict in #12", "merge #12
 * looks risky") matches nothing and asks. For several pull requests see MERGE_LIST_SENTENCE.
 */
const MERGE_SENTENCE = new RegExp(
  [
    MERGE_LEAD,
    '(?:',
    '#(?<hash>\\d+)',
    '|(?:pr|pull request)\\s*#?(?<pr>\\d+)',
    '|https?://github\\.com/(?<repo>[\\w.-]+/[\\w.-]+)/pull/(?<url>\\d+)/?',
    '|it|this|that|(?:this|that|the|my|our)\\s+(?:pr|pull request)',
    ')',
    `(?:[,\\s]+(?:${MERGE_TAIL_WORDS}|and delete (?:the|its) branch))*`,
    '\\s*[.!?]?$',
  ].join(''),
  'i'
);

const LISTED_PULL =
  '(?:(?:(?:pr|pull request)\\s*)?#\\d+|(?:pr|pull request)\\s*\\d+|https?://github\\.com/[\\w.-]+/[\\w.-]+/pull/\\d+/?)';
const LIST_SEPARATOR = '(?:\\s*,\\s*(?:and\\s+)?|\\s+and\\s+)';
/**
 * The same sentence naming two or more pull requests, joined only by commas and "and". Each one is named: no "it",
 * no range, and a bare number only after "PRs". No branch deletion, as the sentence does not say whose branch.
 */
const MERGE_LIST_SENTENCE = new RegExp(
  [
    MERGE_LEAD,
    '(?<list>',
    `${LISTED_PULL}(?:${LIST_SEPARATOR}${LISTED_PULL})+`,
    // A comma directly before a digit is a thousands separator ("PRs 1,234"), not a list.
    `|(?:prs|pull requests)\\s*#?\\d+(?:(?!,\\d)${LIST_SEPARATOR}#?\\d+)+`,
    ')',
    `(?:[,\\s]+(?:${MERGE_TAIL_WORDS}))*`,
    '\\s*[.!?]?$',
  ].join(''),
  'i'
);
/** Reads the items of a matched list; the URL form comes first, so digits in a repository name are not an item. */
const LISTED_NUMBER = /https?:\/\/github\.com\/(?<repo>[\w.-]+\/[\w.-]+)\/pull\/(?<url>\d+)|(?<number>\d+)/gi;

/** Sentences of the text; a single line break is read as a space, so a wrapped "Do not\nmerge #12" stays whole. */
function sentences(text: string): string[] {
  return text
    .replace(/[ \t]*\n(?![ \t]*\n)[ \t]*/g, ' ')
    .split(/(?<=[.!?;])\s+|\n+/)
    .map(sentence => sentence.trim())
    .filter(sentence => sentence.length > 0);
}

/** A sentence that is a plain go-ahead: no negation, condition or hedge, and no question unless a polite request. */
function isGoAhead(sentence: string): boolean {
  // A typographic apostrophe (what macOS types by default) reads as a plain one.
  if (HEDGE.test(sentence.replace(/\u2019/g, "'"))) return false;
  return !sentence.includes('?') || (POLITE_REQUEST.test(sentence) && sentence.indexOf('?') === sentence.length - 1);
}

/** Where the merge runs: the chat's repository, and the pull request the app tracks for the chat there. */
export type ChatPlace = {
  /** `owner/name` of the chat folder's github.com origin, lowercased; null when it has none. */
  repo: string | null;
  /** The number of the chat's own tracked pull request in that repository; null when there is none. */
  trackedPr: string | null;
  /** Whether `gh`, given no `--repo` or PR link, acts on that same origin repository. */
  ghPicksOrigin: boolean;
};

/**
 * The pull requests of the chat's repository one sentence plainly asks to merge: those it names, or, for "merge it"
 * / "merge this PR", the one the app tracks for the chat. Empty when it is no such request, or when any URL in it is
 * of another repository, as the merges run in the chat's.
 */
function pullsToMerge(sentence: string, place: ChatPlace): string[] {
  if (!isGoAhead(sentence)) return [];
  const list = MERGE_LIST_SENTENCE.exec(sentence)?.groups?.list;
  if (list !== undefined) {
    const items = [...list.matchAll(LISTED_NUMBER)].map(match => match.groups ?? {});
    if (items.some(({ repo }) => repo !== undefined && repo.toLowerCase() !== place.repo)) return [];
    return items.map(({ url, number }) => url ?? number);
  }
  const groups = MERGE_SENTENCE.exec(sentence)?.groups;
  if (!groups) return [];
  if (groups.repo !== undefined && groups.repo.toLowerCase() !== place.repo) return [];
  const named = groups.hash ?? groups.pr ?? groups.url ?? place.trackedPr;
  return named === null ? [] : [named];
}

/**
 * Whether the user's text plainly asks to merge this pull request in the chat's repository, alone or in a list: the
 * message says only that, one merge sentence with nothing before or after it but closers ("Thanks.", "LGTM!"). Any
 * other sentence, wherever it stands, may change what the merge sentence means, so the card stays.
 */
export function instructsMerge(text: string, number: string, place: ChatPlace): boolean {
  const others = sentences(text).filter(sentence => !isCloser(sentence));
  return others.length === 1 && pullsToMerge(others[0], place).includes(number);
}

/**
 * What may stand beside the merge sentence: a closer from this list as written, with only whitespace and `.` `!` `,`
 * around it and one optional emoji from a short list. Any other character (`?`, a digit, another script or emoji)
 * means it is not a closer.
 */
const CLOSER = new RegExp(
  [
    '^[\\s.!,]*',
    '(?:thanks|thank\\s+you|cheers|please|great|perfect|lgtm|looks\\s+good|go\\s+ahead|do\\s+it|ship\\s+it)',
    '[\\s.!,]*',
    '(?:(?:\\u{1F64F}|\\u{1F44D}|\\u{1F642}|\\u{1F60A}|\\u{1F389})\\u{FE0F}?[\\s.!,]*)?$',
  ].join(''),
  'iu'
);

const isCloser = (sentence: string): boolean => CLOSER.test(sentence);

/** The verb words a saved rule must spell out to cover a floor code: a rule naming only the program never does. */
const RULE_VERBS: Readonly<Record<'pr-merge' | 'force-push', (words: readonly string[]) => boolean>> = {
  'pr-merge': words => words[0] === 'gh' && words[1] === 'pr' && words[2] === 'merge',
  'force-push': words =>
    words[0] === 'git' && words[1] === 'push' && words.slice(2).some(word => PUSH_FORCE.test(word)),
};

/** A saved `Bash(...)` rule as its fixed words, and whether a trailing wildcard lets more words follow. */
function ruleShape(rule: string): { words: string[]; prefix: boolean } | null {
  const match = /^Bash\((.*)\)$/.exec(rule.trim());
  if (!match) return null;
  const prefix = /(:\*|\s\*)$/.test(match[1]);
  const words = match[1]
    .replace(/(:\*|\s*\*)$/, '')
    .split(/\s+/)
    .filter(word => word.length > 0);
  return { words, prefix };
}

/** Whether a saved rule names this target's action and covers the words of the part that does it. */
function ruleCovers(rule: string, target: ConsentTarget): boolean {
  const shape = ruleShape(rule);
  const words = target.words;
  if (!shape || !words || !RULE_VERBS[target.code](shape.words)) return false;
  if (shape.words.some(word => word.includes('*'))) return false;
  const head = shape.words.every((word, index) => words[index] === word);
  return head && (shape.prefix ? words.length >= shape.words.length : words.length === shape.words.length);
}

export type FloorCoverInput = {
  floor: FloorVerdict;
  /** The shell command, when the call is one. */
  command: string | undefined;
  /** The scan could not follow part of the call (an `unverifiable` effect): nothing is covered. */
  unfollowed: boolean;
  /** The text of each command part the tool scanned, by `DecisionPart.index`. */
  parts: readonly string[];
  /** The indexes in `parts` the floor holds (`protected`). */
  flagged: readonly number[];
  irreversible: boolean;
  /**
   * The allow rules the user saved through the app, one of which must name each always-ask action; null when
   * none may count. A rule read from a settings file a repository or the chat can write never counts.
   */
  savedRules: readonly string[] | null;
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
  if (floor.kind !== 'ask' || command === undefined || input.irreversible || input.unfollowed) return null;
  // A line continuation joins words the floor and this file read apart, so no part of such a call is matched.
  if (/\\\r?\n/.test(command)) return null;
  const codes = [...new Set(floor.stops.map(([code]) => code))];
  if (!codes.every(code => CONSENTABLE_CODES.has(code))) return null;
  const targets = consentTargets(command);
  if (!targets || targets.length === 0) return null;
  // The floor and this file must agree on what the command does.
  if (!codes.every(code => targets.some(target => target.code === code))) return null;
  if (!boundOneToOne(input, targets)) return null;
  const { savedRules } = input;
  if (savedRules) {
    const coveringRule = (target: ConsentTarget) => savedRules.find(rule => ruleCovers(rule, target));
    const covering = targets.map(coveringRule);
    const [first] = covering;
    if (first !== undefined && covering.every(rule => rule !== undefined)) {
      // The cover reaches the parts whose own words a rule names; every other part is decided as it would be alone.
      const commands = input.parts.flatMap((text, index) => {
        const own = consentTargets(text);
        return own && own.length > 0 && own.every(target => coveringRule(target) !== undefined) ? [index] : [];
      });
      return { by: 'saved-rule', codes, rule: first, parts: { commands, call: true } };
    }
  }
  return instructedCover(input, targets, codes);
}

/**
 * Whether every part the floor reads as a merge or force-push is one this file bound, in the same order with the
 * same words. The floor's parts are read after a line continuation is joined and this file's before, so a merge
 * split across lines is flagged there and bound nowhere here.
 */
function boundOneToOne(input: FloorCoverInput, targets: readonly ConsentTarget[]): boolean {
  const flagged = new Set(input.flagged);
  const floorParts = input.parts.flatMap((text, index) => {
    const { words } = commandWords(shellWords(text));
    return flagged.has(index) || mayRaiseFloor(words) ? [words] : [];
  });
  return (
    floorParts.length === targets.length &&
    floorParts.every((words, index) => {
      const bound = targets[index].words ?? [];
      return words.length === bound.length && words.every((word, at) => word === bound[at]);
    })
  );
}

/** How many parts the shell text has, as the floor splits it: an assignment alone counts, as it can change the merge. */
const commandParts = (command: string): number =>
  unreadShellParts(command).filter(part => part.trim().length > 0).length;

const deletesBranch = (words: readonly string[] | undefined): boolean =>
  (words ?? []).some(word => word === '-d' || word === '--delete-branch');

/**
 * An instruction covers one PR merge per call, in the chat's repository; each PR a list names is its own call,
 * covered once. A force-push needs a saved rule or the card.
 */
function instructedCover(
  input: FloorCoverInput,
  targets: readonly ConsentTarget[],
  codes: ApprovalReasonCode[]
): FloorCover | null {
  const { turn, place, command } = input;
  // The merge must be the whole call: any other part could change which repository it acts on, or do more.
  if (!turn || !place.repo || targets.length !== 1 || command === undefined || commandParts(command) !== 1) {
    return null;
  }
  const [target] = targets;
  if (target.code !== 'pr-merge' || (target.repo !== undefined && target.repo !== place.repo)) return null;
  // With no repo named, gh picks one from the folder's remotes: it must be the origin checked here.
  if (target.repo === undefined && !place.ghPicksOrigin) return null;
  // Deleting the branch is a remote delete of its own; only a message that asks for it covers it.
  if (deletesBranch(target.words) && !/\bdelete (?:the|its) branch\b/i.test(turn.text)) return null;
  const key = targetKey({ code: 'pr-merge', number: target.number, repo: place.repo });
  if (input.spent.has(key)) return null;
  if (!instructsMerge(turn.text, target.number, place)) return null;
  const parts = { commands: input.parts.map((_, index) => index), call: true };
  return { by: 'instructed', codes, targets: [key], messageId: turn.messageId, parts };
}
