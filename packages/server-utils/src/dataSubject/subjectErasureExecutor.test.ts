import { describe, expect, it, vi } from 'vitest';
import { DATA_HOLDER_REGISTRY } from './registry/index';
import { PLATFORM_LAKES_SYSTEM_USER_ID } from '@bike4mind/common';
import { assertErasableWithoutAccount, SubjectErasureExecutor } from './subjectErasureExecutor';
import type { DataHolderRegistry } from './types';

vi.mock('sst', () => ({ Resource: new Proxy({}, { get: () => ({ value: 'test', name: 'test' }) }) }));

const accountless = { userId: null, emails: ['person@example.com'] };

describe('assertErasableWithoutAccount', () => {
  it('accepts the built-in registry for a person without an account', () => {
    expect(() => assertErasableWithoutAccount(accountless, DATA_HOLDER_REGISTRY)).not.toThrow();
  });

  it('refuses a registry that would delete a file by email without an account', () => {
    const registry: DataHolderRegistry = {
      ...DATA_HOLDER_REGISTRY,
      FabFile: {
        kind: 'holder',
        references: [{ path: 'uploaderEmail', matchBy: 'email', action: 'deleteDocument' }],
      },
    };
    expect(() => assertErasableWithoutAccount(accountless, registry)).toThrow(
      'cannot delete FabFile by uploaderEmail for a person without an account'
    );
    expect(() => assertErasableWithoutAccount({ userId: 'user-1', emails: [] }, registry)).not.toThrow();
  });

  it('ignores a personal email reference, which matches nothing without an account', () => {
    const registry: DataHolderRegistry = {
      DataLake: {
        kind: 'holder',
        references: [{ path: 'ownerEmail', matchBy: 'email', action: 'deleteDocument', scope: 'personal' }],
      },
    };
    expect(() => assertErasableWithoutAccount(accountless, registry)).not.toThrow();
  });
});

describe('SubjectErasureExecutor platform principal guard', () => {
  it('refuses to erase the platform lakes system user before touching anything', async () => {
    const assertLease = vi.fn();
    const executor = new SubjectErasureExecutor(
      { userId: PLATFORM_LAKES_SYSTEM_USER_ID, emails: [] },
      assertLease,
      DATA_HOLDER_REGISTRY
    );
    await expect(executor.run()).rejects.toThrow('cannot be erased');
    expect(assertLease).not.toHaveBeenCalled();
  });
});
