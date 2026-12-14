import { describe, it, expect } from 'vitest';
import {
  FEEDBACK_DIAGNOSTICS_LIMITS,
  hasBugReportDetail,
  parseFeedbackDiagnostics,
  parseFeedbackTurnState,
} from './FeedbackReportTypes';

const request = (index: number) => ({ kind: 'failed_request', at: index, method: 'get', route: '/api/x', status: 500 });

describe('parseFeedbackDiagnostics', () => {
  it('keeps only the newest entries when the buffer is over the cap', () => {
    const parsed = parseFeedbackDiagnostics(Array.from({ length: 50 }, (_, index) => request(index)));

    expect(parsed).toHaveLength(FEEDBACK_DIAGNOSTICS_LIMITS.maxEntries);
    expect(parsed?.[0]?.at).toBe(30);
    expect(parsed?.at(-1)?.at).toBe(49);
  });

  it('strips the query string and masks opaque segments from a route', () => {
    const [entry] =
      parseFeedbackDiagnostics([
        { kind: 'failed_request', at: 1, method: 'GET', route: '/api/reset/' + 'a1'.repeat(20) + '?token=secret' },
      ]) ?? [];

    expect(entry?.route).toBe('/api/reset/:redacted');
  });

  it('drops body-like fields it does not know', () => {
    const [entry] =
      parseFeedbackDiagnostics([{ ...request(1), body: { password: 'x' }, responseData: 'secret' }]) ?? [];

    expect(entry).toBeDefined();
    expect(entry).not.toHaveProperty('body');
    expect(entry).not.toHaveProperty('responseData');
  });

  it('upper-cases the method and clips an oversized message', () => {
    const [entry] =
      parseFeedbackDiagnostics([{ kind: 'console_error', at: 1, method: 'post', message: 'x'.repeat(5000) }]) ?? [];

    expect(entry?.method).toBe('POST');
    expect(entry?.message).toHaveLength(FEEDBACK_DIAGNOSTICS_LIMITS.message);
  });

  it('drops an invalid entry on its own and keeps the rest', () => {
    const parsed = parseFeedbackDiagnostics([{ kind: 'nope', at: 1 }, request(2), 'junk', null]);

    expect(parsed).toHaveLength(1);
    expect(parsed?.[0]?.at).toBe(2);
  });

  it('returns undefined for a non-array or an empty result', () => {
    expect(parseFeedbackDiagnostics('x')).toBeUndefined();
    expect(parseFeedbackDiagnostics([])).toBeUndefined();
    expect(parseFeedbackDiagnostics([{ kind: 'nope' }])).toBeUndefined();
  });
});

describe('parseFeedbackTurnState', () => {
  it('accepts a client id with its error state', () => {
    const state = {
      clientId: 'optimistic-quest-1',
      finishReason: 'max_tokens',
      errorText: 'boom',
      timedOut: true,
      retryCount: 2,
    };
    expect(parseFeedbackTurnState(state)).toEqual(state);
  });

  it('rejects a missing or oversized client id', () => {
    expect(parseFeedbackTurnState({})).toBeUndefined();
    expect(parseFeedbackTurnState({ clientId: 'x'.repeat(500) })).toBeUndefined();
  });
});

describe('hasBugReportDetail', () => {
  it('needs a reason or a non-blank comment', () => {
    expect(hasBugReportDetail({ content: '' })).toBe(false);
    expect(hasBugReportDetail({ content: '  \n ' })).toBe(false);
    expect(hasBugReportDetail({ reason: 'slow', content: '' })).toBe(true);
    expect(hasBugReportDetail({ content: 'it broke' })).toBe(true);
  });
});
