import { isDeepStrictEqual } from 'node:util';
import type { ApprovalPrompt } from '../tools/types';
import type { DecisionPart } from './decide';
import { type GateFacts, partsFromEffects, partsFromPrompt } from './decideInputs';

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

/** Both builders on a prompt a real tool returned; throws when the reported effects disagree with the read-back. */
export function reportedParts(prompt: ApprovalPrompt, tool: string): DecisionPart[] {
  const reported = partsFromEffects(prompt, NO_FACTS, tool);
  const readBack = partsFromPrompt(prompt, NO_FACTS, tool);
  if (!isDeepStrictEqual(reported, readBack)) {
    throw new Error(`${tool}: reported ${JSON.stringify(reported)} but read back ${JSON.stringify(readBack)}`);
  }
  return reported;
}

/** One line per part, `kind effect...`, for compact assertions. */
export const shownParts = (parts: readonly DecisionPart[]): string[] =>
  parts.map(part => [part.kind, ...part.effects].join(' '));
