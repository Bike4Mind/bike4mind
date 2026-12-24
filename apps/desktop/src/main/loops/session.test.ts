import { describe, expect, it } from 'vitest';
import { isCreditStop } from './session';

const error = (errorCode?: string) => ({
  type: 'error' as const,
  sessionId: 's',
  messageId: 'm',
  message: 'Request failed with status 422',
  ...(errorCode ? { errorCode } : {}),
});

describe('isCreditStop', () => {
  it.each(['insufficient_credits', 'spend_cap_exceeded', 'admin_ai_budget_exhausted'])('stops on %s', code => {
    expect(isCreditStop(error(code))).toBe(true);
  });

  it('does not stop on another refusal or a bare error', () => {
    expect(isCreditStop(error('unknown_model'))).toBe(false);
    expect(isCreditStop(error())).toBe(false);
  });
});
