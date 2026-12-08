import { describe, expect, it } from 'vitest';
import { ActivityInsightsReport, defineAbilitiesFor as defineDatabaseAbilities } from '@bike4mind/database';
import { redactUserSecretsForSelf, type IUserDocument } from '@bike4mind/common';
import { User } from '@bike4mind/database';
import { userService } from '@bike4mind/services';
import defineHttpAbilities from './ability';

describe('activity report internal access boundary', () => {
  it('excludes admission state from self serialization and both public mutation schemas', () => {
    const input = {
      id: 'a'.repeat(24),
      activityInsightsReportAdmissions: ['b'.repeat(24)],
      activityCounterWriteFence: 9,
    };
    expect(redactUserSecretsForSelf(input as IUserDocument)).not.toHaveProperty('activityInsightsReportAdmissions');
    expect(userService.updateUserSchema.parse(input)).not.toHaveProperty('activityInsightsReportAdmissions');
    expect(userService.adminUpdateUserSchema.parse(input)).not.toHaveProperty('activityInsightsReportAdmissions');
    expect(redactUserSecretsForSelf(input as IUserDocument)).not.toHaveProperty('activityCounterWriteFence');
    expect(userService.updateUserSchema.parse(input)).not.toHaveProperty('activityCounterWriteFence');
    expect(userService.adminUpdateUserSchema.parse(input)).not.toHaveProperty('activityCounterWriteFence');
  });
  it.each([
    ['anonymous', undefined],
    ['member', { id: 'aaaaaaaaaaaaaaaaaaaaaaaa', isAdmin: false, tags: [] }],
    ['developer', { id: 'aaaaaaaaaaaaaaaaaaaaaaaa', isAdmin: false, tags: ['Developer'] }],
    ['admin', { id: 'aaaaaaaaaaaaaaaaaaaaaaaa', isAdmin: true, tags: [] }],
  ] as const)('keeps %s out of registered report reads and writes', (_role, value) => {
    const user = value as IUserDocument | undefined;
    const report = new ActivityInsightsReport({
      subjectIds: ['aaaaaaaaaaaaaaaaaaaaaaaa'],
      result: { message: 'private shared report' },
    });
    for (const define of [defineHttpAbilities, defineDatabaseAbilities]) {
      const ability = define(user);
      expect(ability.can('read', User, 'activityInsightsReportAdmissions')).toBe(false);
      expect(ability.can('update', User, 'activityInsightsReportAdmissions')).toBe(false);
      expect(ability.can('read', User, 'activityCounterWriteFence')).toBe(false);
      expect(ability.can('update', User, 'activityCounterWriteFence')).toBe(false);
      for (const operation of ['create', 'read', 'update', 'delete', 'manage']) {
        expect(ability.can(operation, ActivityInsightsReport)).toBe(false);
        expect(ability.can(operation, report)).toBe(false);
      }
    }
  });
});
