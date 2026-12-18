import type { ApprovalPrompt } from '../tools/types';
import type { DecisionPart } from './decide';
import { type GateFacts, partsFromEffects } from './decideInputs';

/** A call no rule names and no chat answer covers. */
export const NO_FACTS: GateFacts = {
  verdict: null,
  partRules: null,
  ruleCoversFolder: () => false,
  standing: false,
  patternAllows: () => false,
  shapeAllowed: false,
  folderAllowed: () => false,
  refused: false,
};

/** The parts of a prompt a real tool returned, from the effects it reports. */
export function reportedParts(prompt: ApprovalPrompt, tool: string): DecisionPart[] {
  return partsFromEffects(prompt, NO_FACTS, tool);
}

/** One line per part, `kind effect...`, for compact assertions. */
export const shownParts = (parts: readonly DecisionPart[]): string[] =>
  parts.map(part => [part.kind, ...part.effects].join(' '));
