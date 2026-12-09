import type { ChatApprovalMode } from '@shared/chat';
import { type ApprovalGate, partAllowed } from '../tools/ApprovalGate';
import { scanShell } from '../tools/shellScan';
import type { ApprovalAlways, ApprovalPart, ApprovalPrompt, ToolContext, ToolDefinition } from '../tools/types';
import { onlyTheAppMayAnswer } from './approvalJudge';
import { decide, type Decision, type DecisionPart, type PartVerdict } from './decide';
import { type GateFacts, partsFromEffects, partsFromPrompt } from './decideInputs';
import { placeUnread } from './decideUnread';
import { hardFloor } from './hardFloor';
import { onceOnly, withoutSigning } from './onceOnly';
import { isWithin } from '../tools/paths';
import { resolveSubject } from './resolveSubject';
import { CLAUDE_CODE_TOOLS, type PermissionRuleSet, type PermissionSubject } from './rules';
import { permissionSubject } from './subject';

/**
 * The shadow comparison for the decision prototype: one call through today's gate order and through
 * `decide`, on the same prompt, rules and chat allowances. Test support only.
 *
 * `legacyVerdict` mirrors ChatService.awaitApproval up to the point it would show a card or call
 * the judge, and must stay in sync with it until the migration in
 * apps/desktop/docs/approval-decision-design.md retires that order.
 */

export interface ShadowCall {
  tool: ToolDefinition;
  name: string;
  input: Record<string, unknown>;
  context: ToolContext;
  mode: ChatApprovalMode;
  gate: ApprovalGate;
  rules?: PermissionRuleSet;
  /** The repeat-call guard fired for this call. */
  looping?: boolean;
  /** Hold what the scan could not read on the sub-command that is unread (`placeUnread`), not on the call. */
  placeUnread?: boolean;
}

export interface ShadowResult {
  legacy: { verdict: PartVerdict; by: string };
  next: Decision;
  /** `decide` on the parts the tool reports itself (`partsFromEffects`), without `placeUnread`. */
  native: Decision;
  /** What `partsFromPrompt` and `partsFromEffects` built, without `placeUnread`, for comparing them. */
  readBack: DecisionPart[];
  reported: DecisionPart[];
  reasonCodes: readonly string[];
}

const SHELL_TOOL_NAMES: ReadonlySet<string> = new Set(CLAUDE_CODE_TOOLS.Bash.tools);

const askedDirectories = (always: ApprovalAlways, mode: ChatApprovalMode): readonly string[] =>
  mode === 'auto' ? (always.writtenDirectories ?? always.directories) : always.directories;

const modeCovers = (mode: ChatApprovalMode, part: ApprovalPart): boolean =>
  mode === 'full' || (mode === 'auto' && (part.ask === undefined || part.ask.mode === 'ask'));

interface Gathered {
  prompt: ApprovalPrompt | undefined;
  subject: PermissionSubject;
  sessionId: string;
  command: string | undefined;
}

/** Today's order after the prompt and subject are in hand: ChatService.awaitApproval, autoApproves and decideParts. */
function legacyVerdict(call: ShadowCall, gathered: Gathered): ShadowResult['legacy'] {
  const { mode, gate, rules } = call;
  const { prompt: gatedPrompt, subject, sessionId, command } = gathered;
  const verdict = rules?.size ? rules.evaluate(subject) : { decision: null };
  if (verdict.decision === 'deny') return { verdict: 'deny', by: 'deny-rule' };
  const floor = hardFloor(gatedPrompt, command);
  if (floor.kind === 'refuse') return { verdict: 'deny', by: 'floor' };
  const floorHeld = floor.kind === 'ask';
  const askedByRule = verdict.decision === 'ask';
  if ((!gatedPrompt || gatedPrompt.catalogSkillRead) && !askedByRule) return { verdict: 'allow', by: 'ungated' };
  // The chat signing grant as awaitApproval consults it, keyed on the working folder; a project grant needs
  // PermissionService, which this does not have.
  const root = call.context.workingDirectory;
  const signed =
    gatedPrompt?.signingConsent !== undefined &&
    mode === 'auto' &&
    !floorHeld &&
    !askedByRule &&
    root !== undefined &&
    gatedPrompt.signingConsent.folders.every(folder => isWithin(root, folder)) &&
    gate.signingGranted(sessionId, root);
  const prompt: ApprovalPrompt =
    gatedPrompt && signed
      ? withoutSigning(gatedPrompt)
      : (gatedPrompt ?? { detail: call.name, key: `rule-ask\x00${call.name}` });
  const stuck = call.looping === true && mode === 'auto' && !prompt.repeatSafe;
  const escapesSandbox = prompt.reasonCodes?.includes('sandbox-escape') === true;
  if (verdict.decision === 'allow' && !floorHeld && !escapesSandbox) return { verdict: 'allow', by: 'allow-rule' };

  const always = prompt.always;
  const uncovered = (directories: readonly string[]): string[] => gate.uncoveredDirectories(sessionId, directories);
  if (!(prompt.irreversible || onceOnly(prompt) || askedByRule)) {
    if (gate.isStanding(sessionId, prompt.chatKey ?? prompt.key)) return { verdict: 'allow', by: 'chat-allowance' };
    if (!floorHeld && always) {
      const folders = uncovered(askedDirectories(always, mode)).length === 0;
      if (!prompt.askInAuto && gate.coversCommands(sessionId, always) && folders) {
        return { verdict: 'allow', by: 'chat-allowance' };
      }
      if (always.shape && gate.coversShape(sessionId, always.namespace, always.shape) && folders) {
        return { verdict: 'allow', by: 'chat-allowance' };
      }
    }
  }

  const byPart = !(prompt.irreversible || onceOnly(prompt) || askedByRule || floorHeld);
  const perPart = prompt.byPart || prompt.byPartWithRules;
  if (byPart && perPart && always && always.commands.length > 0 && !always.ungranted?.length) {
    const byRule = rules?.size ? rules.shellParts(subject) : null;
    const allowed = gate.allowedPatterns(sessionId, always.namespace);
    const open = always.commands.filter(
      (part, index) =>
        !byRule?.[index] && (part.needsRule || (!partAllowed(allowed, part) && (stuck || !modeCovers(mode, part))))
    );
    const allByRule = always.commands.every((_, index) => byRule?.[index]);
    const asked = askedDirectories(always, mode);
    const outside = allByRule ? asked.filter(directory => !rules?.coversFolder(directory)) : asked;
    if (open.length === 0 && uncovered(outside).length === 0) return { verdict: 'allow', by: 'parts' };
  }

  if (!askedByRule && !floorHeld && !prompt.irreversible && !prompt.askInFull) {
    if (mode === 'full') return { verdict: 'allow', by: 'mode' };
    if (mode === 'auto' && !stuck && !prompt.askInAuto) {
      if (uncovered(always ? askedDirectories(always, mode) : []).length === 0) return { verdict: 'allow', by: 'mode' };
    }
  }
  const judged =
    mode === 'auto' && !askedByRule && !floorHeld && !stuck && !prompt.irreversible && !onlyTheAppMayAnswer(prompt);
  if (judged) return { verdict: 'judge', by: 'judge' };
  const by = askedByRule ? 'ask-rule' : floorHeld ? 'floor' : stuck ? 'loop' : 'mode';
  return { verdict: 'ask', by };
}

/** The same facts the legacy order reads, for `partsFromPrompt`. */
function gateFacts(call: ShadowCall, gathered: Gathered): GateFacts {
  const { gate, rules } = call;
  const { prompt, subject, sessionId, command } = gathered;
  const verdict = rules?.size ? rules.evaluate(subject) : { decision: null };
  const partRules = rules?.size ? rules.shellParts(subject) : null;
  const always = prompt?.always;
  const patterns = always ? gate.allowedPatterns(sessionId, always.namespace) : [];
  return {
    verdict: verdict.decision ? { list: verdict.decision, text: verdict.rule.text } : null,
    partRules: partRules ? partRules.map(rule => rule?.text ?? null) : null,
    ruleCoversFolder: directory => rules?.coversFolder(directory) ?? false,
    standing: prompt ? gate.isStanding(sessionId, prompt.chatKey ?? prompt.key) !== null : false,
    patternAllows: part => partAllowed(patterns, part),
    shapeAllowed: Boolean(always?.shape && gate.coversShape(sessionId, always.namespace, always.shape)),
    folderAllowed: directory => gate.uncoveredDirectories(sessionId, [directory]).length === 0,
    refused: hardFloor(prompt, command).kind === 'refuse',
  };
}

/**
 * Runs one call both ways. Null for a call neither order decides: an interactive tool, or one whose
 * own check or path resolution refuses it before any decision.
 */
export async function shadowCall(call: ShadowCall): Promise<ShadowResult | null> {
  const { tool, input, context } = call;
  if (tool.interactive) return null;
  let prompt: ApprovalPrompt | undefined;
  let subject: PermissionSubject;
  try {
    if (tool.approval && (!tool.needsApproval || (await tool.needsApproval(input, context)))) {
      prompt = await tool.approval(input, context);
    }
    subject = permissionSubject(call, prompt, context);
    if (call.rules?.size) subject = await resolveSubject(subject);
  } catch {
    return null;
  }
  const command = SHELL_TOOL_NAMES.has(call.name) && typeof input.command === 'string' ? input.command : undefined;
  const gathered: Gathered = { prompt, subject, sessionId: context.sessionId ?? '', command };
  const facts = gateFacts(call, gathered);
  const readBack = partsFromPrompt(prompt, facts, call.name);
  const reported = partsFromEffects(prompt, facts, call.name);
  if (call.placeUnread && command !== undefined) {
    const start = context.workingDirectory ?? context.roots[0] ?? process.cwd();
    const scan = await scanShell(command, start, context.roots).catch(() => null);
    facts.unread = stops => placeUnread(scan, stops);
  }
  const parts = facts.unread ? partsFromPrompt(prompt, facts, call.name) : readBack;
  const decideOn = (on: readonly DecisionPart[]): Decision =>
    decide({ mode: call.mode, parts: on, looping: call.looping, judge: 'ready' });
  return {
    legacy: legacyVerdict(call, gathered),
    next: decideOn(parts),
    native: decideOn(reported),
    readBack,
    reported,
    reasonCodes: prompt?.reasonCodes ?? [],
  };
}

/** How the two orders differ on one call: `looser` is the only kind that could be a false allow. */
export type ShadowDifference = 'same' | 'looser' | 'stricter';

const RANK: Readonly<Record<PartVerdict, number>> = { allow: 0, judge: 1, ask: 2, deny: 3 };

export function shadowDifference(result: ShadowResult): ShadowDifference {
  const [legacy, next] = [RANK[result.legacy.verdict], RANK[result.next.verdict]];
  return next === legacy ? 'same' : next < legacy ? 'looser' : 'stricter';
}
