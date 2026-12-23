import { AxiosError, AxiosHeaders } from 'axios';
import { describe, expect, it } from 'vitest';
import {
  VOICE_BUSY_MESSAGE,
  VOICE_FREE_PAUSED_MESSAGE,
  VOICE_START_FALLBACK_MESSAGE,
  VOICE_USER_LIMIT_MESSAGE,
  formatVoiceStartError,
  voiceStartErrorCode,
} from './voiceStartError';

const httpError = (status: number, data: unknown) =>
  new AxiosError('Request failed', 'ERR_BAD_RESPONSE', undefined, undefined, {
    status,
    statusText: '',
    headers: {},
    config: { headers: new AxiosHeaders() },
    data,
  });

describe('formatVoiceStartError', () => {
  it.each([
    ['voice_capacity_reached', 503, VOICE_BUSY_MESSAGE],
    ['voice_provider_unavailable', 503, VOICE_BUSY_MESSAGE],
    ['voice_user_limit', 403, VOICE_USER_LIMIT_MESSAGE],
    ['voice_free_paused', 403, VOICE_FREE_PAUSED_MESSAGE],
  ])('maps %s to its copy', (errorCode, status, message) => {
    expect(formatVoiceStartError(httpError(status, { error: 'server text', errorCode }))).toBe(message);
  });

  it('keeps the agreed busy copy', () => {
    expect(VOICE_BUSY_MESSAGE).toBe('Voice is busy right now. Try again in a few minutes.');
  });

  it("shows any other refusal's own text with no status prefix", () => {
    const message = formatVoiceStartError(
      httpError(422, { error: 'Insufficient credits', errorCode: 'insufficient_credits' })
    );
    expect(message).toBe('Insufficient credits');
  });

  it("shows the daily limit refusal in the server's words, which carry the configured number", () => {
    const error = "You've used today's 7 free voice minutes. They reset at 00:00 UTC.";
    expect(formatVoiceStartError(httpError(429, { error, errorCode: 'voice_free_daily_limit' }))).toBe(error);
  });

  it('falls back when the response carries no text', () => {
    expect(formatVoiceStartError(httpError(500, undefined))).toBe(VOICE_START_FALLBACK_MESSAGE);
    expect(formatVoiceStartError(httpError(500, '<html>'))).toBe(VOICE_START_FALLBACK_MESSAGE);
    expect(formatVoiceStartError(new Error('boom'))).toBe(VOICE_START_FALLBACK_MESSAGE);
  });
});

describe('voiceStartErrorCode', () => {
  it("returns the server's code", () => {
    expect(voiceStartErrorCode(httpError(429, { errorCode: 'voice_free_daily_limit' }))).toBe('voice_free_daily_limit');
  });

  it.each([
    ['a non-string code', httpError(429, { errorCode: 429 })],
    ['no code', httpError(422, { error: 'Insufficient credits' })],
    ['a non-object body', httpError(500, '<html>')],
    ['no body', httpError(500, undefined)],
    ['an error that is not a response', new Error('boom')],
  ])('is null for %s', (_name, err) => {
    expect(voiceStartErrorCode(err)).toBeNull();
  });
});
