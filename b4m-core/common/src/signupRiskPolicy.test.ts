import { describe, expect, it } from 'vitest';
import {
  SIGNUP_GRANT_RISK_REASON,
  SIGNUP_GRANT_RISK_SIGNALS,
  signupGrantHoldReasons,
  signupRiskPolicySchema,
} from './signupRiskPolicy';

const rule = (signal: string, overrides: Record<string, unknown> = {}) => ({
  signal,
  comparison: signal.endsWith('Signups') ? 'gte' : 'eq',
  threshold: 1,
  weight: 4,
  missing: 'score',
  missingWeight: 0,
  ...overrides,
});
const policy = (...rules: unknown[]) => ({
  enabled: true,
  version: 'synthetic',
  reducedAt: 2,
  reviewAt: 4,
  reducedFraction: 0.5,
  rules,
});
const accepts = (value: unknown) => signupRiskPolicySchema.safeParse(value).success;

describe('signupRiskPolicySchema', () => {
  it('still reads a stored policy that predates the newer signals', () => {
    const older = SIGNUP_GRANT_RISK_SIGNALS.filter(
      signal => signal !== 'torExit' && signal !== 'usernamePatternSignups'
    );
    expect(accepts(policy(...older.map(signal => rule(signal))))).toBe(true);
    expect(accepts(policy(...SIGNUP_GRANT_RISK_SIGNALS.map(signal => rule(signal))))).toBe(true);
  });

  it('takes a count threshold for the username pattern and only yes or no for the exit list', () => {
    expect(accepts(policy(rule('usernamePatternSignups', { threshold: 3 })))).toBe(true);
    expect(accepts(policy(rule('torExit', { threshold: 3 })))).toBe(false);
    expect(accepts(policy(rule('torExit', { comparison: 'gte' })))).toBe(false);
  });

  it.each(['torExit', 'usernamePatternSignups'])('never lets an unknown %s add to a hold', signal => {
    expect(accepts(policy(rule(signal, { missing: 'review' })))).toBe(false);
    expect(accepts(policy(rule(signal, { missingWeight: 1 })))).toBe(false);
    expect(accepts(policy(rule('ipSignups', { missing: 'review' })))).toBe(true);
  });
});

describe('signupGrantHoldReasons', () => {
  it.each(SIGNUP_GRANT_RISK_SIGNALS)('has admin copy for %s, not its key', signal => {
    const copy = SIGNUP_GRANT_RISK_REASON[signal](signal.endsWith('Signups') ? 2 : true);
    expect(copy).toMatch(/^(\d+ )?\w+ /);
    expect(copy).not.toBe(signal);
    expect(copy).not.toMatch(/[a-z][A-Z]|undefined|null|NaN/);
  });

  it('lists each matched signal with its count', () => {
    expect(
      signupGrantHoldReasons({
        status: 'evaluated',
        reasons: ['usernamePatternSignups', 'torExit'],
        signals: { torExit: true, usernamePatternSignups: 12 },
      })
    ).toEqual(['Signed up from a Tor exit', '12 other signups this week share this username pattern']);
  });

  it('uses the singular for one other signup', () => {
    expect(SIGNUP_GRANT_RISK_REASON.usernamePatternSignups(1)).toBe(
      '1 other signup this week shares this username pattern'
    );
  });

  it('says so when the policy was unreadable or a required check had no answer', () => {
    expect(signupGrantHoldReasons({ status: 'unavailable', reasons: [] })).toEqual([
      'The signup policy could not be read.',
    ]);
    expect(signupGrantHoldReasons({ status: 'evaluated', reasons: [] })).toEqual([
      'A signup check could not be completed.',
    ]);
  });
});
