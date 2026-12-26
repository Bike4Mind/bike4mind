import { WebClient } from '@slack/web-api';

const SLACK_USER_CLIENT_TIMEOUT_MS = 10_000;

/** A Slack client acting as one person, which fails fast on a rate limit instead of sleeping or retrying. */
export function createSlackUserClient(token: string): WebClient {
  return new WebClient(token, {
    retryConfig: { retries: 0 },
    rejectRateLimitedCalls: true,
    timeout: SLACK_USER_CLIENT_TIMEOUT_MS,
  });
}
