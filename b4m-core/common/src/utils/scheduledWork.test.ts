import { describe, expect, it } from 'vitest';
import { resolveScheduledWorkPayer, scheduledWorkOwnerLeft } from './scheduledWork';

describe('resolveScheduledWorkPayer', () => {
  const owner = { organizationId: 'org-saved' };
  const members = ['org-saved', 'org-1'];

  it.each([
    ['a stored organization', { payerOrganizationId: 'org-1' }, 'org-1'],
    ['stored personal credits over the saved payer', { payerOrganizationId: null }, null],
    ['the saved payer when nothing is stored', {}, 'org-saved'],
  ])('pays with %s', (_label, stored, organizationId) => {
    expect(resolveScheduledWorkPayer(stored, owner, members)).toEqual({ status: 'pays', organizationId });
  });

  it('ignores a saved payer the owner is no longer a member of when nothing is stored', () => {
    expect(resolveScheduledWorkPayer({}, owner, [])).toEqual({ status: 'pays', organizationId: null });
  });

  it.each([
    ['payer', { payerOrganizationId: 'org-1' }],
    ['working organization', { payerOrganizationId: null, workingOrganizationId: 'org-1' }],
    ['working organization alone', { workingOrganizationId: 'org-1' }],
  ])('never falls back to another account once the owner left the %s', (_label, stored) => {
    expect(resolveScheduledWorkPayer(stored, owner, ['org-saved'])).toEqual({ status: 'owner_left' });
  });

  it('lets a live service account use the organization it acts for, and stops once it is retired', () => {
    const stored = { payerOrganizationId: 'org-1' };
    const account = { serviceAccountOrganizationId: 'org-1' };
    expect(resolveScheduledWorkPayer(stored, account, [])).toEqual({ status: 'pays', organizationId: 'org-1' });
    expect(resolveScheduledWorkPayer(stored, { ...account, serviceAccountRetiredAt: new Date() }, [])).toEqual({
      status: 'owner_left',
    });
  });
});

it('scheduledWorkOwnerLeft needs a named organization', () => {
  expect(scheduledWorkOwnerLeft({ payerOrganizationId: null }, [])).toBe(false);
  expect(scheduledWorkOwnerLeft({}, [])).toBe(false);
});
