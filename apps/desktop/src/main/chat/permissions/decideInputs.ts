import type { ApprovalPart, ApprovalPrompt } from '../tools/types';
import type { ApprovalReasonCode } from './approvalReasons';
import type { DecisionPart, Effect, PartRule } from './decide';
import { isFloorCode, shellFloorReasons } from './hardFloor';
import type { UnreadStops } from './decideUnread';
import { onceOnly } from './onceOnly';
import { shellEffectReasons } from './shellEffects';

/**
 * Turns today's approval prompt, and what the rule set and the chat's allowances say about it, into
 * the parts `decide` takes. Part of the prototype: imported by nothing in the live pipeline.
 *
 * Today a tool reports reason codes for the call as a whole plus the modes each stops. This reads
 * those back into effects, and places a code on the sub-command that caused it wherever a detector
 * that reads one sub-command's words can say which. The migration replaces the reading-back with
 * tools that report effects per part (`partsFromEffects`); see apps/desktop/docs/approval-decision-design.md.
 */

/** What a code means when the tool says it stops Full access, beyond the hard-floor codes. */
const FULL_STOP_EFFECTS: Partial<Record<ApprovalReasonCode, Effect>> = {
  'sandbox-escape': 'escape',
  // Must stay in sync with JUDGED_FULL_STOPS in approvalJudge.ts: the stops the judge may weigh.
  unreadable: 'unverifiable',
  unfollowable: 'unverifiable',
  'git-unlisted': 'unverifiable',
};

/** What a code means when it stops Approve for me only. */
const AUTO_STOP_EFFECTS: Partial<Record<ApprovalReasonCode, Effect>> = {
  'env-file-read': 'secret-read',
  'outbound-write': 'remote-write',
  'mcp-unmarked': 'remote-write',
  'mcp-changes': 'remote-write',
  'mcp-destructive': 'remote-write',
  'broad-cleanup': 'discard',
  'discards-changes': 'discard',
  'remote-package': 'foreign-code',
  'remote-clone': 'foreign-code',
  'git-program': 'foreign-code',
  'git-path-unplaced': 'foreign-code',
};

/** The effect a reason code stands for, given the modes the tool says it stops; null for card context. */
export function effectOfCode(code: ApprovalReasonCode, stops: { auto: boolean; full: boolean }): Effect | null {
  if (code === 'refused') return 'refused';
  if (code === 'irreversible') return 'irreversible';
  if (stops.full) return isFloorCode(code) ? 'protected' : (FULL_STOP_EFFECTS[code] ?? 'consent');
  if (stops.auto) return AUTO_STOP_EFFECTS[code] ?? 'guarded';
  return null;
}

/** What the rule set and the chat's saved answers say about one call; gathered by the caller. */
export interface GateFacts {
  /** `PermissionRuleSet.evaluate`: the one rule that settles the call as a whole, if any. */
  verdict: PartRule | null;
  /** `PermissionRuleSet.shellParts`: the allow rule covering each sub-command, in order. */
  partRules: readonly (string | null)[] | null;
  /** `PermissionRuleSet.coversFolder`. */
  ruleCoversFolder: (directory: string) => boolean;
  /** An "Allow in this chat" given for this exact call (`ApprovalGate.isStanding`). */
  standing: boolean;
  /** A remembered pattern covers this sub-command (`partAllowed`). */
  patternAllows: (part: ApprovalPart) => boolean;
  /** A remembered shape covers this command (`ApprovalGate.coversShape`). */
  shapeAllowed: boolean;
  /** The chat already allowed this folder (`ApprovalGate.uncoveredDirectories`). */
  folderAllowed: (directory: string) => boolean;
  /** `hardFloor` refuses the command outright. */
  refused: boolean;
  /**
   * `placeUnread` for this call's scan: the effect each sub-command carries for what the scan could not
   * read, or null when the call as a whole holds it. Absent: the call holds it, as the live order does.
   */
  unread?: (stops: UnreadStops) => readonly (Effect | null)[] | null;
}

const WHOLE_CALL = 'the whole call';

/** Codes one sub-command's own words settle, so the part that caused each can be named. */
function codesOfCommand(words: string): ApprovalReasonCode[] {
  const floor = shellFloorReasons({ commands: [{ words }], envFiles: [], outbound: [], writes: [] });
  // A forced push is placed by the scan's push facts, not by the words alone: it stays with the call.
  return [...floor, ...shellEffectReasons([{ words }])].map(([code]) => code).filter(code => code !== 'force-push');
}

const unique = <T>(values: readonly T[]): T[] => [...new Set(values)];

/** What a tool, or the reading-back of its codes, says each part of one call does. */
interface ReportedEffects {
  /** Per sub-command, in script order: what it does beyond its base `read` or `write`. */
  commands: readonly (readonly Effect[])[];
  /** What holds for the call as a whole. */
  call: readonly Effect[];
  /** Read the `askInAuto` and `askInFull` flags when no reported effect accounts for them. */
  flagFallback: boolean;
}

/**
 * The parts of one call. `prompt` is undefined for a call no tool gates; `tool` names the part then.
 * Every part of a script gets `read` or `write` plus what its own words add; a reason that holds
 * for the script as a whole lands on a `call` part, which only an answer for the whole call covers.
 */
export function partsFromPrompt(prompt: ApprovalPrompt | undefined, facts: GateFacts, tool: string): DecisionPart[] {
  if (!prompt || prompt.catalogSkillRead) return ungatedParts(facts, tool);
  const codes = prompt.reasonCodes ?? [];
  const fullStops = prompt.stopCodes?.full ?? (prompt.askInFull ? codes : []);
  const autoStops = prompt.stopCodes?.auto ?? (prompt.askInAuto ? codes : []);
  const effectOf = (code: ApprovalReasonCode): Effect | null =>
    effectOfCode(code, { auto: autoStops.includes(code), full: fullStops.includes(code) });
  const stopping = unique(codes.filter(code => effectOf(code) !== null));

  const commands = prompt.always?.commands ?? [];
  const placed = new Set<ApprovalReasonCode>();
  const own: Effect[][] = commands.map(command => {
    const placedHere = codesOfCommand(command.words ?? command.text).filter(code => stopping.includes(code));
    placedHere.forEach(code => placed.add(code));
    const effects = placedHere.map(code => effectOf(code) as Effect);
    if (command.ask) {
      effects.push('secret-read');
      placed.add('env-file-read');
    }
    return effects;
  });

  const unreadStops = {
    unfollowable: stopping.includes('unfollowable'),
    gitUnlisted: stopping.includes('git-unlisted'),
  };
  const unread = unreadStops.unfollowable || unreadStops.gitUnlisted ? facts.unread?.(unreadStops) : null;
  if (unread && unread.length === own.length) {
    unread.forEach((effect, index) => {
      if (effect) own[index]?.push(effect);
    });
    placed.add('unfollowable').add('git-unlisted');
  }

  const vouched = commands.map(command => prompt.byPartWithRules === true && !command.needsRule);
  const call = stopping.filter(code => !placed.has(code)).map(code => effectOf(code) as Effect);
  return buildParts(prompt, facts, tool, { commands: guardBesideEffects(own, vouched), call, flagFallback: true });
}

/**
 * The same parts as `partsFromPrompt`, from the effects the tool reports itself (`ApprovalPart.effects`
 * and `ApprovalPrompt.effects`) rather than read back from its codes and flags. Ignores `facts.unread`.
 */
export function partsFromEffects(prompt: ApprovalPrompt | undefined, facts: GateFacts, tool: string): DecisionPart[] {
  if (!prompt || prompt.catalogSkillRead) return ungatedParts(facts, tool);
  const commands = (prompt.always?.commands ?? []).map(command => command.effects ?? []);
  return buildParts(prompt, facts, tool, { commands, call: prompt.effects ?? [], flagFallback: false });
}

function ungatedParts(facts: GateFacts, tool: string): DecisionPart[] {
  const call: DecisionPart = { id: tool, kind: 'call', effects: facts.refused ? ['refused'] : [] };
  return [facts.verdict ? { ...call, rule: facts.verdict } : call];
}

/**
 * Design section 5: beside a sub-command with an effect of its own, only a part the tool vouches for as
 * a readable read (`vouched`: `byPartWithRules` and no `ApprovalPart.needsRule`) rides on the mode; any
 * other carries `guarded`, so it takes a rule or the same answer as the effect. Must stay the one
 * source of this rule for the shell tool (shellTools.ts) and `partsFromPrompt`.
 */
export function guardBesideEffects(effects: readonly (readonly Effect[])[], vouched: readonly boolean[]): Effect[][] {
  const besideEffect = effects.some(own => own.some(effect => OWN_EFFECTS.has(effect)));
  return effects.map((own, index) =>
    besideEffect && !vouched[index] && !own.some(effect => STOPS_AUTO.has(effect)) ? [...own, 'guarded'] : [...own]
  );
}

/** What both builders share: base effects, rules, allowances, `once`, folder parts and the call part. */
function buildParts(prompt: ApprovalPrompt, facts: GateFacts, tool: string, reported: ReportedEffects): DecisionPart[] {
  const wholeRule = facts.verdict ?? undefined;
  const base: Effect = prompt.repeatSafe ? 'read' : 'write';
  const once = onceOnly(prompt) ? ({ once: true } as const) : {};
  const blocking = wholeRule && wholeRule.list !== 'allow' ? wholeRule : undefined;
  const commands = prompt.always?.commands ?? [];
  const parts: DecisionPart[] = commands.map((command, index) => {
    const rule = facts.partRules?.[index];
    const allowance = facts.standing
      ? 'exact'
      : facts.patternAllows(command)
        ? 'pattern'
        : facts.shapeAllowed
          ? 'shape'
          : undefined;
    return {
      id: command.words ?? command.text,
      kind: 'command',
      index,
      effects: unique([base, ...(reported.commands[index] ?? [])]),
      ...(rule ? { rule: { list: 'allow', text: rule } as const } : {}),
      ...(allowance ? { allowance } : {}),
      ...once,
    };
  });

  const everyCommandByRule = commands.length > 0 && commands.every((_, index) => facts.partRules?.[index]);
  const written = prompt.always?.writtenDirectories ?? prompt.always?.directories ?? [];
  for (const directory of prompt.always?.directories ?? []) {
    // A Read or Edit rule clears a folder only for a call that rules allow whole, as PermissionRuleSet.allowing does.
    const byRule = everyCommandByRule && facts.ruleCoversFolder(directory);
    const allowance = facts.standing ? 'exact' : facts.folderAllowed(directory) ? 'folder' : undefined;
    parts.push({
      id: directory,
      kind: 'folder',
      effects: [written.includes(directory) ? 'write-outside' : 'read'],
      ...(byRule ? { rule: { list: 'allow', text: 'a Read or Edit rule for this folder' } as const } : {}),
      ...(allowance ? { allowance } : {}),
      ...once,
    });
  }

  const whole: Effect[] = [...reported.call];
  if (prompt.irreversible) whole.push('irreversible');
  if (facts.refused) whole.push('refused');
  if (reported.flagFallback) {
    const effects = [...whole, ...parts.flatMap(part => part.effects)];
    // A tool that asks without saying why: the flag alone says which modes stop.
    if (prompt.askInFull && !effects.some(effect => STOPS_FULL.has(effect))) whole.push('consent');
    else if (prompt.askInAuto && !effects.some(effect => STOPS_AUTO.has(effect))) whole.push('guarded');
  }
  if (commands.length === 0) whole.unshift(base);
  if (whole.length > 0 || blocking) {
    const allowed = wholeRule?.list === 'allow' ? wholeRule : undefined;
    const allowance = facts.standing ? 'exact' : facts.shapeAllowed ? 'shape' : undefined;
    parts.push({
      id: commands.length > 0 ? WHOLE_CALL : tool,
      kind: 'call',
      effects: unique(whole),
      ...((blocking ?? allowed) ? { rule: blocking ?? allowed } : {}),
      ...(allowance ? { allowance } : {}),
      ...once,
    });
  }
  return parts;
}

/** The effects a sub-command's own words can carry that stop Approve for me alone. */
const OWN_EFFECTS: ReadonlySet<Effect> = new Set(['remote-write', 'discard', 'foreign-code']);
const STOPS_FULL: ReadonlySet<Effect> = new Set(['unverifiable', 'consent', 'escape', 'protected', 'irreversible']);
const STOPS_AUTO: ReadonlySet<Effect> = new Set([
  ...STOPS_FULL,
  'write-outside',
  'secret-read',
  'remote-write',
  'discard',
  'foreign-code',
  'guarded',
]);
