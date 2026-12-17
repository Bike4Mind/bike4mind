/**
 * Embed widget usage events, one structured log line each (message `embed_event`), for reporting in
 * CloudWatch Logs Insights, e.g. `filter @message like 'embed_event' | stats count() by event, mode, keyId`.
 * Logs, not analytics counters: logEvent writes the key owner's User row per event, which would be
 * a hot row under widget traffic. Never put page URLs, page text or message content here.
 * Written by pages/api/embed/session.ts and server/chatCompletion/external/embedRoute.ts.
 */
export const EMBED_EVENT_LOG = 'embed_event';

export type EmbedEvent =
  | { event: 'session_started'; keyId: string; mode: 'anonymous' | 'identified'; oauthClientId?: string }
  | { event: 'sign_in_required'; keyId: string; surface: 'session' | 'chat' }
  | {
      event: 'chat_turn';
      keyId: string;
      mode: 'anonymous' | 'identified';
      /** Sent and used, sent but dropped (URL origin not allowed), or not sent. */
      pageContext: 'used' | 'dropped' | 'none';
    };

export function logEmbedEvent(logger: { info: (message: string, meta?: object) => void }, event: EmbedEvent): void {
  logger.info(EMBED_EVENT_LOG, event);
}
