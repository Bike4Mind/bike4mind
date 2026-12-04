import { describe, expect, it } from 'vitest';
import { ActivityInsightsReport, defineAbilitiesFor as defineDatabaseAbilities } from '@bike4mind/database';
import type { IUserDocument } from '@bike4mind/common';
import defineHttpAbilities from './ability';

describe('activity report internal access boundary', () => {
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
      for (const operation of ['create', 'read', 'update', 'delete', 'manage']) {
        expect(ability.can(operation, ActivityInsightsReport)).toBe(false);
        expect(ability.can(operation, report)).toBe(false);
      }
    }
  });
});
