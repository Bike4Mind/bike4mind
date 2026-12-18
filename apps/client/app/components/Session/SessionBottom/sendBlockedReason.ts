import type { TFunction } from 'i18next';

export type SendBlockedReason =
  | 'generating'
  | 'othersTurn'
  | 'sending'
  | 'loadingNotebook'
  | 'loadingModels'
  | 'modelsError'
  | 'noModels'
  | 'connecting'
  | 'reconnecting'
  | 'uploading';

/**
 * Why the composer can't send right now, or null when it can. The single gate for the Send
 * button, Enter-to-send and voice-to-send, so they can never disagree about whether a send
 * is allowed. Input emptiness is not a reason: an empty composer shows no Send button.
 */
export function getSendBlockedReason(params: {
  isGenerating: boolean;
  /** In a shared notebook, another person's turn is running; see othersRunningTurn. */
  isOthersTurnRunning?: boolean;
  submitting: boolean;
  /**
   * The composer's notebook is not open in the sessions context yet (see composerDraftSessionId), so
   * a send now would go out with no session, or the previous one.
   */
  isSessionOpening?: boolean;
  isModelsLoading: boolean;
  isModelsError: boolean;
  hasModels: boolean;
  isSocketOpen: boolean;
  /** False until the socket first opens, so the first connect isn't reported as a reconnect. */
  hasSocketEverOpened: boolean;
  hasActiveUploads: boolean;
}): SendBlockedReason | null {
  if (params.isGenerating) return 'generating';
  if (params.isOthersTurnRunning) return 'othersTurn';
  if (params.submitting) return 'sending';
  if (params.isSessionOpening) return 'loadingNotebook';
  if (params.isModelsLoading) return 'loadingModels';
  if (!params.hasModels) return params.isModelsError ? 'modelsError' : 'noModels';
  if (!params.isSocketOpen) return params.hasSocketEverOpened ? 'reconnecting' : 'connecting';
  if (params.hasActiveUploads) return 'uploading';
  return null;
}

/** User-facing text for a blocked reason; shared by the Send tooltip and the blocked-send toast. */
export function getSendBlockedLabel(reason: SendBlockedReason, t: TFunction): string {
  switch (reason) {
    case 'generating':
      return t('session.sendBlocked.generating', 'A response is still generating');
    case 'othersTurn':
      return t('session.sendBlocked.othersTurn', 'Someone else is asking. Send when the answer lands');
    case 'sending':
      return t('session.sendBlocked.sending', 'Sending...');
    case 'loadingNotebook':
      return t('session.sendBlocked.loadingNotebook', 'Loading notebook...');
    case 'loadingModels':
      return t('session.loadingModels', 'Loading AI models\u2026');
    case 'modelsError':
      return t('session.sendBlocked.modelsError', "Couldn't load AI models");
    case 'noModels':
      return t('session.sendBlocked.noModels', 'No models available');
    case 'connecting':
      return t('session.sendBlocked.connecting', 'Connecting...');
    case 'reconnecting':
      return t('session.sendBlocked.reconnecting', 'Reconnecting...');
    case 'uploading':
      return t('session.sendBlocked.uploading', 'Uploading files...');
  }
}

/**
 * Text for the blocked-send toast. Same as the Send tooltip except 'sending': a bare "Sending..."
 * toasted after a refused reply-choice click would read as if that click went out.
 */
export function getBlockedSendToastLabel(reason: SendBlockedReason, t: TFunction): string {
  if (reason === 'sending') return t('session.sendBlocked.sendingToast', 'Another message is still sending');
  return getSendBlockedLabel(reason, t);
}

// 'generating' and 'sending' are already obvious from the Stop button / spinner beside the composer.
const COMPOSER_TOASTED_REASONS: ReadonlySet<SendBlockedReason> = new Set([
  'othersTurn',
  'loadingNotebook',
  'loadingModels',
  'modelsError',
  'noModels',
  'connecting',
  'reconnecting',
  'uploading',
]);

export const BLOCKED_SEND_TOAST_WINDOW_MS = 3_000;

/**
 * Returns a predicate saying whether a blocked send should toast its reason now, at most once per
 * reason per window. By default (Enter in the composer) only reasons the composer doesn't already
 * show toast; `toastEveryReason` is for a click on a control away from the composer (a reply
 * choice), where the Stop button may be out of sight and a silent refusal reads as a dead button.
 */
export function createBlockedSendToastGate({
  windowMs = BLOCKED_SEND_TOAST_WINDOW_MS,
  toastEveryReason = false,
}: { windowMs?: number; toastEveryReason?: boolean } = {}) {
  const lastShownAt = new Map<SendBlockedReason, number>();
  return (reason: SendBlockedReason, now = Date.now()): boolean => {
    if (!toastEveryReason && !COMPOSER_TOASTED_REASONS.has(reason)) return false;
    const last = lastShownAt.get(reason);
    if (last !== undefined && now - last < windowMs) return false;
    lastShownAt.set(reason, now);
    return true;
  };
}
