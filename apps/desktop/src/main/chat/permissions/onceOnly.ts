import type { ApprovalPrompt } from '../tools/types';

/** An "always" on this card allows this call only: `allowOnce`, or a signing call a signing grant has not cleared. */
export function onceOnly(prompt: Pick<ApprovalPrompt, 'allowOnce' | 'signingConsent'>): boolean {
  return prompt.allowOnce === true || prompt.signingConsent !== undefined;
}
