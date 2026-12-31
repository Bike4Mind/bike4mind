import { describe, expect, it, vi } from 'vitest';
import type { IUserDocument } from '@bike4mind/common';
import { resolveResearchAccounts } from './researchAccounts';

const OWNER = 'owner-1';

const resolve = (
  input: Partial<Parameters<typeof resolveResearchAccounts>[0]>,
  { memberOrgIds = ['org-1', 'org-2'], owner = {} as Partial<IUserDocument> } = {}
) =>
  resolveResearchAccounts(
    {
      lake: { id: 'lake-1', createdByUserId: OWNER },
      actorUserId: OWNER,
      payerOrganizationId: null,
      mustRun: false,
      ...input,
    },
    {
      db: {
        users: { findById: vi.fn(async () => ({ id: OWNER, ...owner }) as IUserDocument) },
        organizations: { findMembershipOrgIds: vi.fn(async () => memberOrgIds) },
      },
    }
  );
const orgLake = { id: 'lake-1', createdByUserId: OWNER, organizationId: 'org-2' };

describe('resolveResearchAccounts', () => {
  it("stores the owner's selected account and the organization the lake belongs to", async () => {
    await expect(resolve({ lake: orgLake, payerOrganizationId: 'org-1' })).resolves.toEqual({
      payerOrganizationId: 'org-1',
      workingOrganizationId: 'org-2',
    });
  });

  it('refuses an account the owner does not belong to', async () => {
    await expect(resolve({ payerOrganizationId: 'org-9' })).rejects.toThrow(/belong to/);
  });

  it("never bills another manager's selected account: it keeps the stored one", async () => {
    await expect(
      resolve({ actorUserId: 'manager', payerOrganizationId: 'org-1', stored: { payerOrganizationId: null } })
    ).resolves.toEqual({ payerOrganizationId: null, workingOrganizationId: null });
  });

  it("records the owner's saved payer when another manager saves a schedule stored without one", async () => {
    await expect(
      resolve({ actorUserId: 'manager', payerOrganizationId: null }, { owner: { organizationId: 'org-1' } as never })
    ).resolves.toEqual({ payerOrganizationId: 'org-1', workingOrganizationId: null });
  });

  it('keeps a schedule paused when the owner left: another manager cannot resume it', async () => {
    const stored = { payerOrganizationId: 'org-1', workingOrganizationId: null };
    const manager = { actorUserId: 'manager', stored };
    await expect(resolve({ ...manager, mustRun: true }, { memberOrgIds: [] })).rejects.toThrow(/not a member/);
    await expect(resolve({ ...manager, mustRun: false }, { memberOrgIds: [] })).resolves.toEqual(stored);
  });

  it('stores none for a platform lake', async () => {
    await expect(resolve({ lake: { ...orgLake, ownerKind: 'platform' } })).resolves.toEqual({});
  });
});
