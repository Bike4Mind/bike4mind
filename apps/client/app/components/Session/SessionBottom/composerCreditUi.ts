export interface ComposerCreditUi {
  /** Out of credits: CreditsWarning takes the place of the message box. */
  replaceComposer: boolean;
  /** Low but not out: the dismissible notice sits above the message box. */
  lowCreditsNotice: boolean;
  /** Send and voice are disabled in the toolbar. */
  toolbarBlocked: boolean;
}

/**
 * What the composer shows for the credit balance. The single gate for the out-of-credits
 * block, the low-credits notice and the toolbar, so they can never disagree.
 *
 * Without models there is nothing to send with, and the composer's placeholder says so
 * (noModelsPlaceholder), so neither credit notice is shown then - but the toolbar still blocks
 * an exhausted balance.
 */
export function getComposerCreditUi(params: {
  enforceCredits: boolean;
  effectiveCredits: number;
  /** A voice session ran the balance out; it counts as exhausted whatever the number says. */
  exhaustedByVoice: boolean;
  hasModels: boolean;
  lowWarningDismissed: boolean;
  lowThreshold: number;
  /**
   * A core tutorial walk runs in this notebook. Its turns replay a recording and never reach a model, so the message
   * box stays; anything else typed there is still refused at send (validateChatInput).
   */
  tutorialWalk?: boolean;
  /** The server continues the chat on a low-cost model at zero credits. Chat only: voice stays blocked. */
  continuesWithoutCredits?: boolean;
}): ComposerCreditUi {
  const { enforceCredits, effectiveCredits, exhaustedByVoice, hasModels } = params;
  const exhausted = effectiveCredits <= 0 || exhaustedByVoice;
  const low = !exhausted && effectiveCredits < params.lowThreshold;
  return {
    replaceComposer:
      enforceCredits && exhausted && hasModels && !params.tutorialWalk && !params.continuesWithoutCredits,
    lowCreditsNotice: enforceCredits && low && hasModels && !params.lowWarningDismissed,
    toolbarBlocked: enforceCredits && exhausted,
  };
}
