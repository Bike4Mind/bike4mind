import { describe, it, expect, vi } from 'vitest';
import { ADMIN_ASSISTANT_SURFACE, type ISessionDocument } from '@bike4mind/common';

vi.mock('@client/app/hooks/data/settings', () => ({ useGetSettingsValue: () => undefined }));

import { isModelLocked, isOwnCreditGateWaived } from './modelLock';

const session = (surface?: string) => ({ surface }) as Pick<ISessionDocument, 'surface'>;

describe.each([
  ['isModelLocked', isModelLocked],
  ['isOwnCreditGateWaived', isOwnCreditGateWaived],
])('%s', (_name, check) => {
  it('applies only to the admin assistant when the platform pays', () => {
    expect(check(session(ADMIN_ASSISTANT_SURFACE), true)).toBe(true);
  });

  it('leaves the admin assistant alone when the platform does not pay', () => {
    expect(check(session(ADMIN_ASSISTANT_SURFACE), false)).toBe(false);
  });

  it('never applies to another surface or a missing session', () => {
    expect(check(session(), true)).toBe(false);
    expect(check(null, true)).toBe(false);
  });
});
