// Per-request timeouts for calls whose never-settling await would strand the composer.
// Deliberately not a global axios default: uploads and long LLM calls run far longer.

/**
 * Send-path requests that only create or enqueue work (session create, the turns endpoint, agent attach).
 * Must stay >= the server's own ceiling - the Next server Lambda timeout (infra/web.ts) and the
 * CloudFront originReadTimeout (infra/router.ts), both 60s. Aborting earlier while the server
 * still finishes lets a retry create a second, separately billed quest.
 */
export const SEND_REQUEST_TIMEOUT_MS = 60_000;

/**
 * Websocket connect-ticket mint. Must outlast a cold Next server start (observed up to ~16s)
 * while staying well under the 60s server ceiling. A rejection feeds react-use-websocket's getUrl retry/backoff.
 */
export const WEBSOCKET_TICKET_TIMEOUT_MS = 20_000;
