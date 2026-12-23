import type { ChatApprovalMode } from '@shared/chat';

/**
 * The one approval decision function: ChatService.awaitApproval decides every tool call through it
 * (via decideCall.ts). The design is in apps/desktop/docs/approval-decision-design.md.
 *
 * A call is a list of parts (each sub-command of a script, each folder it reaches outside the
 * granted ones, and the call as a whole). Every part carries the effects it has, from a closed set.
 * Each part is decided by the same ordered deciders, and the call runs only when every part is
 * allowed. Matching rules, looking up "Allow in this chat" answers and reading a command are the
 * caller's job (see decideInputs.ts): this module only orders those facts.
 */

/**
 * What a part of a call does, weakest first. `read` and `write` stay inside the granted folders;
 * the next six are specific reasons Approve for me stops; `unverifiable` is a command the app
 * cannot read; `unread-write` is one that may write, is not fully read, and runs under no profile that
 * contains its writes, so every mode asks; the rest are never a mode's to decide.
 */
export const EFFECTS = [
  'read',
  'write',
  'write-outside',
  'secret-read',
  'remote-write',
  'discard',
  'foreign-code',
  'guarded',
  'unverifiable',
  'unread-write',
  'session-code-outside',
  'consent',
  'identity',
  'escape',
  'protected',
  'irreversible',
  'refused',
] as const;

export type Effect = (typeof EFFECTS)[number];

/** A mode's answer for an effect: run it, ask the user, or refuse it. */
export type ModeAnswer = 'allow' | 'ask' | 'deny';

const GUARDED = { ask: 'ask', auto: 'allow', full: 'allow' } as const;
const EVERY_MODE_ASKS = { ask: 'ask', auto: 'ask', full: 'ask' } as const;

/** The whole mode policy: one row per effect. */
export const MODE_TABLE: Readonly<Record<Effect, Readonly<Record<ChatApprovalMode, ModeAnswer>>>> = {
  read: { ask: 'ask', auto: 'allow', full: 'allow' },
  write: { ask: 'ask', auto: 'allow', full: 'allow' },
  'write-outside': GUARDED,
  'secret-read': GUARDED,
  'remote-write': GUARDED,
  discard: GUARDED,
  'foreign-code': GUARDED,
  guarded: GUARDED,
  unverifiable: GUARDED,
  'unread-write': EVERY_MODE_ASKS,
  // A call outside the full sandbox running code this session set up: asked in Approve for me, run in Full access.
  'session-code-outside': { ask: 'ask', auto: 'ask', full: 'allow' },
  consent: GUARDED,
  identity: { ask: 'ask', auto: 'ask', full: 'allow' },
  escape: { ask: 'ask', auto: 'ask', full: 'allow' },
  protected: EVERY_MODE_ASKS,
  irreversible: EVERY_MODE_ASKS,
  refused: { ask: 'deny', auto: 'deny', full: 'deny' },
};

/**
 * How an "Allow in this chat" answer covers a part: `exact` is this very call, `pattern` a
 * sub-command prefix, `shape` an unreadable command with only its run-time words different,
 * `folder` a folder outside the granted ones.
 */
export type AllowanceKind = 'exact' | 'pattern' | 'shape' | 'folder';

/**
 * Whether a saved allow rule may cover an effect, and which chat allowances may. `wholeTool`: an allow
 * rule for the whole tool (`Bash(*)`) settles it too, though that rule names no part of the call.
 */
export const COVER: Readonly<
  Record<Effect, { rule: boolean; wholeTool?: true; allowances: readonly AllowanceKind[] }>
> = {
  read: { rule: true, allowances: ['exact', 'pattern', 'shape', 'folder'] },
  write: { rule: true, allowances: ['exact', 'pattern', 'shape'] },
  'write-outside': { rule: true, allowances: ['exact', 'folder'] },
  // A pattern covers a secret read only when it was given on a card that showed that reason;
  // the caller reports `pattern` for such a part only then (ApprovalGate's `askedOver`).
  'secret-read': { rule: true, allowances: ['exact', 'pattern'] },
  'remote-write': { rule: true, allowances: ['exact'] },
  discard: { rule: true, allowances: ['exact'] },
  'foreign-code': { rule: true, allowances: ['exact'] },
  guarded: { rule: true, allowances: ['exact'] },
  unverifiable: { rule: true, allowances: ['exact', 'shape'] },
  'unread-write': { rule: true, wholeTool: true, allowances: ['exact'] },
  // An exact chat answer is keyed on the write generation so a rewrite asks again.
  'session-code-outside': { rule: false, allowances: ['exact'] },
  consent: { rule: true, allowances: ['exact'] },
  identity: { rule: true, allowances: ['exact'] },
  escape: { rule: false, allowances: [] },
  protected: { rule: false, allowances: ['exact'] },
  irreversible: { rule: false, allowances: [] },
  refused: { rule: false, allowances: [] },
};

/** The hard floor: effects no saved rule and no mode lets through. */
const FLOOR: ReadonlySet<Effect> = new Set(['protected', 'irreversible', 'refused']);

/** The decider that settled a part, in the order they are consulted. */
export type DecisionStep =
  | 'ungated'
  | 'deny-rule'
  | 'floor'
  | 'ask-rule'
  | 'allow-rule'
  | 'chat-allowance'
  | 'loop'
  | 'named-site'
  | 'instructed'
  | 'floor-rule'
  | 'mode';

export interface PartRule {
  list: 'deny' | 'ask' | 'allow';
  /** The rule as the user wrote it, for the card and the log. */
  text: string;
}

export interface DecisionPart {
  /** What the card and the log call this part: the sub-command, the folder, or the tool. */
  id: string;
  kind: 'command' | 'folder' | 'call';
  /** For a command part: its position in the script. */
  index?: number;
  /** Empty for a call no tool gates (a file read): only a deny or ask rule can stop it. */
  effects: readonly Effect[];
  /** The strongest rule that names this part: deny over ask over allow. */
  rule?: PartRule;
  /** For the call part: an allow rule for the whole tool, which settles only `COVER.wholeTool` effects. */
  toolRule?: PartRule;
  /** The widest "Allow in this chat" answer that covers this part. */
  allowance?: AllowanceKind;
  /** Consent to this part is never remembered, so no chat allowance covers it. */
  once?: true;
}

export interface DecisionInput {
  mode: ChatApprovalMode;
  parts: readonly DecisionPart[];
  /** The same effectful call was repeated: Approve for me withdraws its own cover. */
  looping?: boolean;
  /**
   * The signed-in site this call acts on is named in text the user typed in this chat, and acting on it
   * is the call's only reason to ask. The waiver covers a part whose one guarded effect is `identity`.
   */
  namedSite?: boolean;
  sandboxEscapeRule?: string;
  outsideSandboxRule?: string;
  outboundWriteRule?: string;
  /**
   * The call's floor ask is one the user plainly asked for in their latest typed turn, or one a saved allow
   * rule names by its action (statedConsent.ts). It settles the `protected` floor effect only: `irreversible`
   * and `refused` stay, as do an ask rule, the repeat-call guard and every other effect of the call.
   * It settles that effect only on the parts it names; any other part's `protected` still asks.
   */
  floorCover?: ({ by: 'instructed' } | { by: 'saved-rule'; rule: string }) & { parts: CoveredParts };
}

/** The parts a floor cover reaches: command parts by `DecisionPart.index`, and the call part. */
export type CoveredParts = { commands: readonly number[]; call: boolean };

const reachesPart = (parts: CoveredParts, part: DecisionPart): boolean =>
  part.kind === 'command'
    ? part.index !== undefined && parts.commands.includes(part.index)
    : part.kind === 'call' && parts.call;

export type PartVerdict = 'allow' | 'ask' | 'deny';

export interface PartDecision {
  id: string;
  kind: DecisionPart['kind'];
  /** For a command part: its position in the script. */
  index?: number;
  verdict: PartVerdict;
  step: DecisionStep;
  /** The effect that decided the part; absent for an ungated part or a rule that settled it whole. */
  effect?: Effect;
  rule?: string;
}

export interface Decision {
  verdict: PartVerdict;
  parts: PartDecision[];
}

const RANK: Readonly<Record<PartVerdict, number>> = { allow: 0, ask: 1, deny: 2 };

const worst = <T extends { verdict: PartVerdict }>(decisions: readonly T[]): T | undefined =>
  decisions.reduce<T | undefined>(
    (held, next) => (held === undefined || RANK[next.verdict] > RANK[held.verdict] ? next : held),
    undefined
  );

type EffectDecision = Omit<PartDecision, 'id' | 'kind'>;

/**
 * One effect of one part through the deciders, after the deny rule: floor, ask rule, allow rule,
 * allowance, then in Approve for me the repeat-call guard and the named-site waiver, then the mode.
 */
function decideEffect(part: DecisionPart, effect: Effect, input: DecisionInput): EffectDecision {
  const cover = COVER[effect];
  const allowance = part.once ? undefined : part.allowance;
  const asksByRule = part.rule?.list === 'ask';
  if (FLOOR.has(effect)) {
    if (effect === 'refused') return { verdict: 'deny', step: 'floor', effect };
    const covered =
      effect === 'protected' && input.floorCover && reachesPart(input.floorCover.parts, part) && !asksByRule;
    if (covered && input.mode === 'auto' && input.looping) return { verdict: 'ask', step: 'loop', effect };
    if (covered && input.floorCover?.by === 'saved-rule') {
      return { verdict: 'allow', step: 'floor-rule', effect, rule: input.floorCover.rule };
    }
    if (covered) return { verdict: 'allow', step: 'instructed', effect };
    // Only an answer given for this exact call on its own floor card settles it again.
    const settled = !asksByRule && allowance !== undefined && cover.allowances.includes(allowance);
    return settled ? { verdict: 'allow', step: 'chat-allowance', effect } : { verdict: 'ask', step: 'floor', effect };
  }
  if (asksByRule) return { verdict: 'ask', step: 'ask-rule', effect, rule: part.rule?.text };
  if (input.outsideSandboxRule && (effect === 'session-code-outside' || effect === 'escape')) {
    return { verdict: 'allow', step: 'allow-rule', effect, rule: input.outsideSandboxRule };
  }
  if (input.sandboxEscapeRule && effect === 'escape') {
    return { verdict: 'allow', step: 'allow-rule', effect, rule: input.sandboxEscapeRule };
  }
  if (input.outboundWriteRule && effect === 'remote-write') {
    return { verdict: 'allow', step: 'allow-rule', effect, rule: input.outboundWriteRule };
  }
  if (part.rule?.list === 'allow' && cover.rule) {
    return { verdict: 'allow', step: 'allow-rule', effect, rule: part.rule.text };
  }
  if (part.toolRule && cover.wholeTool)
    return { verdict: 'allow', step: 'allow-rule', effect, rule: part.toolRule.text };
  if (allowance !== undefined && cover.allowances.includes(allowance)) {
    return { verdict: 'allow', step: 'chat-allowance', effect };
  }
  if (input.mode === 'auto' && effect !== 'read' && input.looping) return { verdict: 'ask', step: 'loop', effect };
  // Acting on a signed-in site the user named runs in Approve for me; only the repeat-call guard above still asks.
  if (input.mode === 'auto' && effect === 'identity' && input.namedSite && onlyIdentity(part)) {
    return { verdict: 'allow', step: 'named-site', effect };
  }
  return { verdict: MODE_TABLE[effect][input.mode], step: 'mode', effect };
}

/** A part whose effects beyond its base read or write are `identity` alone. */
const onlyIdentity = (part: DecisionPart): boolean =>
  part.effects.every(effect => effect === 'identity' || effect === 'read' || effect === 'write');

function decidePart(part: DecisionPart, input: DecisionInput): PartDecision {
  const named = { id: part.id, kind: part.kind, ...(part.index !== undefined ? { index: part.index } : {}) };
  if (part.rule?.list === 'deny') return { ...named, verdict: 'deny', step: 'deny-rule', rule: part.rule.text };
  if (part.effects.length === 0) {
    return part.rule?.list === 'ask'
      ? { ...named, verdict: 'ask', step: 'ask-rule', rule: part.rule.text }
      : { ...named, verdict: 'allow', step: part.rule?.list === 'allow' ? 'allow-rule' : 'ungated' };
  }
  // A part is only as allowed as its least allowed effect.
  const decisions = part.effects.map(effect => decideEffect(part, effect, input));
  const decided = worst(decisions) as EffectDecision;
  // An allowed part names the floor cover that let its always-ask effect through, so the record says why it ran.
  const cover =
    decided.verdict === 'allow' && decisions.find(each => each.step === 'instructed' || each.step === 'floor-rule');
  return { ...named, ...(cover || decided) };
}

/**
 * Decides every part, then the call: refused if any part is, asked if any part asks, and
 * run otherwise. A call with no parts is ungated and runs.
 */
export function decide(input: DecisionInput): Decision {
  const parts = input.parts.map(part => decidePart(part, input));
  return { verdict: worst(parts)?.verdict ?? 'allow', parts };
}

/** The parts a card names: every part that is not already allowed. */
export function askedParts(decision: Decision): PartDecision[] {
  return decision.parts.filter(part => part.verdict !== 'allow');
}
