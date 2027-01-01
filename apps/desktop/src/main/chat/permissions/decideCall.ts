import type { ChatApprovalMode } from '@shared/chat';
import { OUTBOUND_WRITE_RULE, SANDBOX_ESCAPE_RULE, OUTSIDE_SANDBOX_RULE } from '@shared/permissions';
import { type ApprovalGate, partAllowed, type StandingApproval } from '../tools/ApprovalGate';
import type { ApprovalPrompt } from '../tools/types';
import { decide, type Decision, type DecisionPart } from './decide';
import { type GateFacts, partsFromEffects } from './decideInputs';
import { type FloorVerdict, hardFloor } from './hardFloor';
import { type ChatPlace, type FloorCover, floorCover, type TypedTurn } from './statedConsent';
import {
  CLAUDE_CODE_TOOLS,
  DESKTOP_USER_SOURCE_ID,
  type CompiledRule,
  type PermissionRuleSet,
  type PermissionSubject,
  type PermissionVerdict,
} from './rules';

/**
 * The live approval decision for one tool call: gathers what the rule set, the hard floor and the
 * chat's "Allow in this chat" answers say about it, and asks `decide` (decide.ts). ChatService.awaitApproval
 * acts on the answer; the labelled-set tests (decideCall.test.ts) run the same function.
 */

export interface CallToDecide {
  /** The tool's name, for a call no tool gates. */
  name: string;
  /** What the tool's own check returned; undefined for a call no tool gates. */
  prompt: ApprovalPrompt | undefined;
  subject: PermissionSubject;
  rules: PermissionRuleSet | undefined;
  /** The command of a shell tool call, which the hard floor reads for its refusals. */
  command: string | undefined;
  mode: ChatApprovalMode;
  /** The repeat-call guard fired for this call. */
  looping: boolean;
  /** Absent where no approvals are kept (an interactive tool without a gate): no chat answer covers the call. */
  gate?: ApprovalGate;
  sessionId: string;
  /** The ids of the card options that run the call, which an "Allow in this chat" is filed under. */
  optionIds?: readonly string[];
  /** False where the user's allow rules do not apply (a shell call in a web-synced chat); deny and ask rules still do. */
  allowRules?: boolean;
  /**
   * What the user typed to open the running turn (typedUserText.ts `currentTurnTypedText`), read only in
   * Approve for me and Full access: a floor ask it plainly names, for that target, runs without a card.
   */
  turn?: TypedTurn | null;
  /** Targets this turn's instruction already ran (statedConsent.ts `targetKey`): each runs once per turn. */
  spentTargets?: ReadonlySet<string>;
  /** The chat's repository and tracked pull request, which an instruction to merge must name. */
  place?: ChatPlace;
}

/** A rule the user saved through the app, as against one read from a settings file a repository or the chat can write. */
const savedInApp = (rule: CompiledRule): boolean =>
  rule.source.id === DESKTOP_USER_SOURCE_ID || rule.source.id.startsWith('desktop-project:');

export interface CallDecision {
  decision: Decision;
  /** The parts `decide` was given, from the effects the tool reports. */
  parts: DecisionPart[];
  /** The rule that settles the call as a whole, if any. */
  verdict: PermissionVerdict;
  floor: FloorVerdict;
  /** The allow rule covering each sub-command, in order; null unless the call is decided part by part. */
  partRules: (CompiledRule | null)[] | null;
  /**
   * The scan vouches for deciding this shell call part by part (`byPart` / `byPartWithRules`), and nothing that
   * holds for the call as a whole (irreversible, once only, an ask rule, the floor) rules that out. Only then do
   * per-part rules and remembered patterns cover single sub-commands; otherwise the call is settled whole.
   */
  perPart: boolean;
  /** The "Allow in this chat" answer given for this exact call, with the option it picked. */
  standing: StandingApproval | null;
  /** The repeat-call guard applies: Approve for me, and a call that does more than observe. */
  stuck: boolean;
  /** The named-site waiver may apply: the prompt names a site the user typed, and that site is its one reason to ask. */
  namedSite: boolean;
  sandboxEscapeRule?: CompiledRule;
  outsideSandboxRule?: CompiledRule;
  outboundWriteRule?: CompiledRule;
  /** The floor ask is covered by the user's latest typed turn or by a saved rule naming its action. */
  floorCover: FloorCover | null;
  /** The saved rule that covered the floor ask, for the record. */
  floorRule?: CompiledRule;
}

export function isShellOutboundWrite(name: string, prompt: ApprovalPrompt | undefined): boolean {
  return CLAUDE_CODE_TOOLS.Bash.tools.includes(name) && (prompt?.reasonCodes?.includes('outbound-write') ?? false);
}

export function isOutsideSandboxShell(name: string, prompt: ApprovalPrompt | undefined): boolean {
  return (
    CLAUDE_CODE_TOOLS.Bash.tools.includes(name) &&
    prompt?.sandboxed !== true &&
    // A failed script check can only ever be allowed once (see COVER in decide.ts), and session code whose contents
    // the scan could not clear is answered call by call (shellTools.ts `sessionBodyReasons`).
    !(prompt?.reasonCodes?.some(code => code === 'script-unchecked' || code === 'session-code-unchecked') ?? false) &&
    (prompt?.effects?.some(effect => effect === 'escape' || effect === 'session-code-outside') ?? false)
  );
}

export function decideCall(call: CallToDecide): CallDecision {
  const { prompt, rules, gate, sessionId, subject, mode } = call;
  const evaluated: PermissionVerdict = rules?.size ? rules.evaluate(subject) : { decision: null };
  const allowRules = call.allowRules !== false;
  const verdict: PermissionVerdict = !allowRules && evaluated.decision === 'allow' ? { decision: null } : evaluated;
  const floor = hardFloor(prompt, call.command);
  const always = prompt?.always;
  const perPart =
    prompt !== undefined &&
    !(prompt.irreversible || prompt.allowOnce) &&
    verdict.decision !== 'ask' &&
    floor.kind !== 'ask' &&
    (prompt.byPart || prompt.byPartWithRules) === true &&
    always !== undefined &&
    always.commands.length > 0 &&
    !always.ungranted?.length;
  const appAllowRules = allowRules
    ? (rules?.rules ?? []).filter(rule => rule.list === 'allow' && savedInApp(rule))
    : [];
  const blockedByRule = verdict.decision === 'ask' || verdict.decision === 'deny';
  const covered = floorCover({
    floor,
    command: CLAUDE_CODE_TOOLS.Bash.tools.includes(call.name) ? call.command : undefined,
    parts: (always?.commands ?? []).map(command => command.text),
    flagged: (always?.commands ?? []).flatMap((command, index) =>
      (command.effects ?? []).includes('protected') ? [index] : []
    ),
    unfollowed: [prompt?.effects ?? [], ...(always?.commands ?? []).map(command => command.effects ?? [])].some(
      effects => effects.includes('unverifiable')
    ),
    irreversible: prompt?.irreversible === true,
    savedRules: blockedByRule ? null : appAllowRules.map(rule => rule.text),
    turn: mode === 'auto' || mode === 'full' ? (call.turn ?? null) : null,
    place: call.place ?? { repo: null, trackedPr: null, ghPicksOrigin: false },
    spent: call.spentTargets ?? new Set(),
  });
  // A rule covers the always-ask part of a floor call only; its other parts take their own rules, as they would alone.
  const byPartRules = perPart || covered?.by === 'saved-rule';
  const partRules = byPartRules && rules?.size && allowRules ? rules.shellParts(subject) : null;
  const patterns = always && gate ? gate.allowedPatterns(sessionId, always.namespace) : [];
  // A call settled whole is covered by patterns only when every sub-command is, and the scan found no reason to ask.
  const everyCommandAllowed = Boolean(
    !perPart && always && gate && !prompt?.askInAuto && floor.kind !== 'ask' && gate.coversCommands(sessionId, always)
  );
  const toolRule = rules?.size && allowRules ? rules.wholeToolAllow(subject) : null;
  const repeatingAction = call.looping && !prompt?.repeatSafe;
  const stuck = repeatingAction && mode === 'auto';
  const saved = prompt && gate ? gate.isStanding(sessionId, prompt.chatKey ?? prompt.key, call.optionIds) : null;
  const standing = saved ?? (allowRules && prompt?.appLaunchApproval && !repeatingAction ? {} : null);
  const facts: GateFacts = {
    verdict: verdict.decision ? { list: verdict.decision, text: verdict.rule.text } : null,
    partRules: partRules ? partRules.map(rule => rule?.text ?? null) : null,
    ruleCoversFolder: directory => rules?.coversFolder(directory) ?? false,
    standing: standing !== null,
    patternAllows: part => (perPart ? partAllowed(patterns, part) : everyCommandAllowed),
    shapeAllowed: Boolean(always?.shape && gate?.coversShape(sessionId, always.namespace, always.shape)),
    folderAllowed: directory => (gate ? gate.uncoveredDirectories(sessionId, [directory]).length === 0 : false),
    refused: floor.kind === 'refuse',
    toolRule: toolRule ? { list: 'allow', text: toolRule.text } : null,
  };
  const parts = withFloor(partsFromEffects(prompt, facts, call.name), floor);
  const desktopAllow = (name: string) =>
    allowRules
      ? rules?.rules.find(
          rule => rule.list === 'allow' && rule.text === name && rule.source.id === DESKTOP_USER_SOURCE_ID
        )
      : undefined;
  const outsideSandbox = isOutsideSandboxShell(call.name, prompt);
  const sandboxEscapeRule =
    outsideSandbox && prompt?.effects?.includes('escape') ? desktopAllow(SANDBOX_ESCAPE_RULE) : undefined;
  const outsideSandboxRule = outsideSandbox ? desktopAllow(OUTSIDE_SANDBOX_RULE) : undefined;
  const outboundWriteRule = isShellOutboundWrite(call.name, prompt) ? desktopAllow(OUTBOUND_WRITE_RULE) : undefined;
  // As on the card: the waiver applies only where the signed-in site is the prompt's one reason to ask.
  const namedSite =
    Boolean(prompt?.namedSite) && prompt?.reasonCodes?.length === 1 && prompt.reasonCodes[0] === 'signed-in-site';
  const decision = decide({
    mode,
    parts,
    looping: stuck,
    namedSite,
    sandboxEscapeRule: sandboxEscapeRule?.text,
    outsideSandboxRule: outsideSandboxRule?.text,
    outboundWriteRule: outboundWriteRule?.text,
    ...(covered
      ? {
          floorCover:
            covered.by === 'saved-rule'
              ? { by: 'saved-rule', rule: covered.rule, parts: covered.parts }
              : { by: 'instructed', parts: covered.parts },
        }
      : {}),
  });
  return {
    decision,
    parts,
    verdict,
    floor,
    partRules,
    perPart,
    standing,
    stuck,
    namedSite,
    sandboxEscapeRule,
    outsideSandboxRule,
    outboundWriteRule,
    floorCover: covered,
    ...(covered?.by === 'saved-rule' ? { floorRule: appAllowRules.find(rule => rule.text === covered.rule) } : {}),
  };
}

/**
 * hardFloor.ts is the one list of floor items: a call it holds carries `protected` whatever effects the
 * tool reported, so the kernel asks for it in every mode.
 */
function withFloor(parts: DecisionPart[], floor: FloorVerdict): DecisionPart[] {
  if (floor.kind !== 'ask' || parts.some(part => part.effects.includes('protected'))) return parts;
  const call = parts.findLastIndex(part => part.kind === 'call');
  if (call === -1) return parts;
  return parts.map((part, index) => (index === call ? { ...part, effects: [...part.effects, 'protected'] } : part));
}
