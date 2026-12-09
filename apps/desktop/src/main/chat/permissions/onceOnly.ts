import type { ApprovalPrompt } from '../tools/types';

/** An "always" on this card allows this call only: `allowOnce`, or a signing call a signing grant has not cleared. */
export function onceOnly(prompt: Pick<ApprovalPrompt, 'allowOnce' | 'signingConsent'>): boolean {
  return prompt.allowOnce === true || prompt.signingConsent !== undefined;
}

/** The prompt a signing grant leaves: its other stops as `signingConsent` recorded them, and still once-only. */
export function withoutSigning(prompt: ApprovalPrompt): ApprovalPrompt {
  const consent = prompt.signingConsent;
  if (!consent) return prompt;
  const { signingConsent: _consent, askInAuto: _auto, askInFull: _full, ...rest } = prompt;
  return {
    ...rest,
    ...(consent.askInAuto ? { askInAuto: true as const } : {}),
    ...(consent.askInFull ? { askInFull: true as const } : {}),
    stopCodes: consent.stopCodes,
    allowOnce: true,
  };
}
