import type { ChatApprovalMode, ChatApprovalWhyBy } from '@shared/chat';
import type { ApprovalPrompt } from '../tools/types';
import type { ApprovalReasonCode } from './approvalReasons';
import { type Decision, type DecisionStep, type Effect, MODE_TABLE, type PartDecision } from './decide';
import { effectOfCode } from './decideInputs';

/**
 * What the card and the approval log say about the deciding step of each part of a call. Reads the
 * kernel's `Decision` (decide.ts) and never decides anything itself.
 */

/**
 * `ChatApprovalWhyBy` is the kernel steps `floor`, `ask-rule` and `loop` plus the effects `escape` and `identity`
 * settled at the `mode` step; this fails to compile if the card names a step or effect the kernel lacks.
 */
type KernelChip = Extract<DecisionStep, 'floor' | 'ask-rule' | 'loop'> | Extract<Effect, 'escape' | 'identity'>;
const _chipsAreKernelNames: Record<ChatApprovalWhyBy, KernelChip> = {
  floor: 'floor',
  'ask-rule': 'ask-rule',
  loop: 'loop',
  escape: 'escape',
  identity: 'identity',
};
void _chipsAreKernelNames;

/** The sentence a command part with no reason of its own gets, by the effect that stopped it. */
const EFFECT_SENTENCE: Readonly<Partial<Record<Effect, string>>> = {
  'remote-write': 'Changes something on another service.',
  discard: 'Discards work that is not saved elsewhere.',
  'foreign-code': 'Runs code the project does not pin.',
  'secret-read': 'Reads a file that usually holds secrets.',
  unverifiable: 'Desktop cannot read what this does.',
  protected: 'Asked in every mode.',
  consent: 'Needs your own go-ahead each time it applies.',
  escape: 'Runs outside the sandbox.',
  'session-git-program': 'Runs git outside the sandbox with a program this session set up (hooks or git settings).',
};

export const effectSentence = (effect: Effect | undefined): string | undefined =>
  effect === undefined ? undefined : EFFECT_SENTENCE[effect];

/** The parts the card asks about (not allowed, not denied: a denied call shows no card). */
const askedPartsOf = (decision: Decision): PartDecision[] => decision.parts.filter(part => part.verdict === 'ask');

/** The log's record of one part: what kind, which step settled it, which effect, and the verdict. No ids, text or paths. */
export type LoggedPart = {
  kind: PartDecision['kind'];
  step: DecisionStep;
  effect?: Effect;
  verdict: PartDecision['verdict'];
};

export function loggedParts(decision: Decision): LoggedPart[] {
  return decision.parts.map(part => ({
    kind: part.kind,
    step: part.step,
    ...(part.effect ? { effect: part.effect } : {}),
    verdict: part.verdict,
  }));
}

/** Whether the prompt says a reason code stops the given mode; a prompt that names no stops means every code does. */
function stopsOf(prompt: ApprovalPrompt, code: ApprovalReasonCode): { auto: boolean; full: boolean } {
  const stops = prompt.stopCodes;
  if (!stops) return { auto: true, full: prompt.askInFull === true };
  return { auto: stops.auto.includes(code), full: stops.full.includes(code) };
}

/**
 * The reason codes for one asked part, from the step that asked and the effect it asked for. Past the
 * steps that name their own code, the prompt's codes whose effect matches the part's; when the tool
 * coded none, the generic code for the mode column of the effect.
 */
function codesOfPart(
  part: PartDecision,
  mode: ChatApprovalMode,
  prompt: ApprovalPrompt | undefined
): ApprovalReasonCode[] {
  if (part.step === 'ask-rule') return ['ask-rule'];
  if (part.step === 'loop') return ['loop'];
  if (part.kind === 'folder') return ['outside-folders'];
  if (part.effect === 'irreversible') return ['irreversible'];
  if (part.step === 'mode' && mode === 'ask') return ['ask-mode'];
  const effect = part.effect;
  const matching = effect
    ? (prompt?.reasonCodes ?? []).filter(code => prompt && effectOfCode(code, stopsOf(prompt, code)) === effect)
    : [];
  if (matching.length > 0) return matching;
  return [effect && MODE_TABLE[effect].full === 'ask' ? 'tool-asks-in-full' : 'tool-asks-in-auto'];
}

/**
 * Why the card was shown, as codes: one or more per asked part, never `part-undecided` and never `unknown`.
 * `floorCodes` are the hard-floor stops (hardFloor.ts) when the floor holds the call: a part reports one deciding
 * effect, and in Ask mode a part's base read can settle it ahead of the floor effect, so the floor's own codes are
 * named here and Ask mode is not.
 */
export function askedForOf(
  decision: Decision,
  mode: ChatApprovalMode,
  prompt: ApprovalPrompt | undefined,
  floorCodes: readonly ApprovalReasonCode[] = []
): ApprovalReasonCode[] {
  const codes = askedPartsOf(decision).flatMap(part => codesOfPart(part, mode, prompt));
  const generic: ApprovalReasonCode[] = ['ask-mode', 'tool-asks-in-full', 'tool-asks-in-auto'];
  const named = floorCodes.length > 0 ? codes.filter(code => !generic.includes(code)) : codes;
  return [...new Set([...named, ...floorCodes])];
}

/** Which chip a card carries, by the deciding step of its asked parts; null for a card the mode alone asks. */
export function chipOf(decision: Decision, mode: ChatApprovalMode, floorHeld = false): ChatApprovalWhyBy | null {
  const asked = askedPartsOf(decision);
  if (floorHeld || asked.some(part => part.step === 'floor')) return 'floor';
  if (asked.some(part => part.step === 'ask-rule')) return 'ask-rule';
  if (asked.some(part => part.step === 'loop')) return 'loop';
  if (mode !== 'auto') return null;
  const byMode = asked.filter(part => part.step === 'mode');
  if (byMode.some(part => part.effect === 'escape')) return 'escape';
  if (byMode.some(part => part.effect === 'identity')) return 'identity';
  return null;
}
