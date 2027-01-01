import type { ApprovalPart, ApprovalPrompt } from '../tools/types';
import type { ApprovalReasonCode } from './approvalReasons';
import type { DecisionPart, Effect, PartRule } from './decide';
import { isFloorCode } from './hardFloor';

/**
 * Turns a tool's approval prompt, and what the rule set and the chat's allowances say about it, into
 * the parts `decide` takes (decideCall.ts). Tools report the effects of each part themselves; the
 * reason codes they also report are for the card and the log, and `effectOfCode` is how a tool turns
 * its own codes into effects.
 */

/** What a code means when the tool says it stops Full access, beyond the hard-floor codes. */
const FULL_STOP_EFFECTS: Partial<Record<ApprovalReasonCode, Effect>> = {
  'sandbox-escape': 'escape',
  unreadable: 'unverifiable',
  unfollowable: 'unverifiable',
  'unread-write': 'unread-write',
  'git-unlisted': 'unverifiable',
};

/** What a code means when it stops Approve for me only. */
const AUTO_STOP_EFFECTS: Partial<Record<ApprovalReasonCode, Effect>> = {
  'sandbox-escape': 'escape',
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
  'signed-in-site': 'identity',
  'git-path-unplaced': 'foreign-code',
  'session-code-outside': 'session-code-outside',
  'session-code-unchecked': 'session-code-outside',
  'session-code-sensitive': 'session-code-outside',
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
  /** `PermissionRuleSet.shellParts`: the allow rule covering each sub-command, in order; null for a call settled whole. */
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
  /** `PermissionRuleSet.wholeToolAllow`: an allow rule for the whole tool, with no deny or ask rule naming the call. */
  toolRule?: PartRule | null;
}

const WHOLE_CALL = 'the whole call';

const unique = <T>(values: readonly T[]): T[] => [...new Set(values)];

/** What a tool says each part of one call does. */
interface ReportedEffects {
  /** Per sub-command, in script order: what it does beyond its base `read` or `write`. */
  commands: readonly (readonly Effect[])[];
  /** What holds for the call as a whole. */
  call: readonly Effect[];
}

/**
 * The parts of one call, from the effects the tool reports (`ApprovalPart.effects` per sub-command and
 * `ApprovalPrompt.effects` for the call). `prompt` is undefined for a call no tool gates; `tool` names
 * the part then. A reason that holds for the script as a whole lands on a `call` part, which only an
 * answer for the whole call covers.
 */
export function partsFromEffects(prompt: ApprovalPrompt | undefined, facts: GateFacts, tool: string): DecisionPart[] {
  if (!prompt || prompt.catalogSkillRead) return ungatedParts(facts, tool);
  const commands = (prompt.always?.commands ?? []).map(command => command.effects ?? []);
  return buildParts(prompt, facts, tool, { commands, call: prompt.effects ?? [] });
}

function ungatedParts(facts: GateFacts, tool: string): DecisionPart[] {
  const call: DecisionPart = { id: tool, kind: 'call', effects: facts.refused ? ['refused'] : [] };
  return [facts.verdict ? { ...call, rule: facts.verdict } : call];
}

/**
 * Design section 5: beside a sub-command with an effect of its own, only a part the tool vouches for as
 * a readable read (`vouched`: `byPartWithRules` and no `ApprovalPart.needsRule`) rides on the mode; any
 * other carries `guarded`, so it takes a rule or the same answer as the effect. Must stay the one
 * source of this rule for the shell tool (shellTools.ts).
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
  const once = prompt.allowOnce ? ({ once: true } as const) : {};
  const blocking = wholeRule && wholeRule.list !== 'allow' ? wholeRule : undefined;
  const commands = prompt.always?.commands ?? [];
  // A call settled whole has no per-part rules: an allow rule for the whole call covers each of its sub-commands.
  const wholeAllow = wholeRule?.list === 'allow' ? wholeRule.text : undefined;
  const commandRules = commands.map((_, index) => (facts.partRules ? facts.partRules[index] : wholeAllow) ?? null);
  const parts: DecisionPart[] = commands.map((command, index) => {
    const rule = commandRules[index];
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

  const everyCommandByRule = commands.length > 0 && commandRules.every(rule => rule !== null);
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
      ...(facts.toolRule ? { toolRule: facts.toolRule } : {}),
      ...once,
    });
  }
  return parts;
}

/** The effects a sub-command's own words can carry that stop Approve for me alone. */
const OWN_EFFECTS: ReadonlySet<Effect> = new Set(['remote-write', 'discard', 'foreign-code']);
const STOPS_FULL: ReadonlySet<Effect> = new Set([
  'unverifiable',
  'unread-write',
  'consent',
  'escape',
  'protected',
  'irreversible',
]);
const STOPS_AUTO: ReadonlySet<Effect> = new Set([
  ...STOPS_FULL,
  'identity',
  'session-code-outside',
  'write-outside',
  'secret-read',
  'remote-write',
  'discard',
  'foreign-code',
  'guarded',
]);
