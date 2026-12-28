import { describe, expect, it } from 'vitest';
import { isAccountChangingPath } from './bobRefusals';

describe('isAccountChangingPath', () => {
  it.each(['/account/delete', '/billing/checkout', '/subscribe', '/payments/new', '/cancel-plan'])(
    'refuses %s',
    path => {
      expect(isAccountChangingPath(path)).toBe(true);
    }
  );

  it.each(['/dashboard', '/settings/profile', '/billing', '/docs/repayment-plans'])('allows %s', path => {
    expect(isAccountChangingPath(path)).toBe(false);
  });
});
