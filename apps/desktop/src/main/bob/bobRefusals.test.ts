import { describe, expect, it } from 'vitest';
import { isAccountChangingLabel, isAccountChangingPath, mayClick } from './bobRefusals';

describe('isAccountChangingLabel', () => {
  it.each([
    'Sign out',
    'Log out',
    'Logout',
    'Sign-off',
    'Delete account',
    'Remove member',
    'Deactivate',
    'Close my account',
    'Unsubscribe',
    'Cancel subscription',
    'Purchase',
    'Buy now',
    'Checkout',
    'Pay $10',
    'Place order',
    'Upgrade plan',
    'Send',
    'Submit',
    'Save preferences',
    'Post comment',
    'Publish',
    'Confirm',
    'Transfer funds',
    'Invite teammates',
  ])('refuses %s', label => {
    expect(isAccountChangingLabel(label)).toBe(true);
  });

  it.each(['Decline', 'Reject all', 'Only necessary', 'Accept', 'Close', 'Dashboard', 'Settings', 'Help'])(
    'allows %s',
    label => {
      expect(isAccountChangingLabel(label)).toBe(false);
    }
  );
});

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

describe('mayClick', () => {
  it('never clicks a form submit, a link, an unlabelled control or an account change', () => {
    expect(mayClick({ label: 'Decline', submits: false, link: false })).toBe(true);
    expect(mayClick({ label: 'Decline', submits: true, link: false })).toBe(false);
    expect(mayClick({ label: 'Decline', submits: false, link: true })).toBe(false);
    expect(mayClick({ label: '  ', submits: false, link: false })).toBe(false);
    expect(mayClick({ label: 'Save and close', submits: false, link: false })).toBe(false);
  });
});
