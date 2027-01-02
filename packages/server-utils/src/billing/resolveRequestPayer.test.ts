import { CreditHolderType, type IUserDocument } from '@bike4mind/common';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  findAccessibleById: vi.fn(),
  findById: vi.fn(),
  findMembershipOrgIds: vi.fn(),
  audit: vi.fn(),
}));
vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', () => ({
  organizationRepository: {
    findById: h.findById,
    findMembershipOrgIds: h.findMembershipOrgIds,
    shareable: { findAccessibleById: h.findAccessibleById },
  },
}));
vi.mock('../utils/orgBillingAudit', async importOriginal => ({
  ...(await importOriginal<typeof import('../utils/orgBillingAudit')>()),
  recordAdminNonMemberBilling: h.audit,
}));

import { resolveRequestPayer, resolveSelectedBillingOrgId, settledRequestPayer } from './resolveRequestPayer';

const HOME = 'a'.repeat(24);
const OTHER = 'b'.repeat(24);

const request = (account?: string, extra: Record<string, unknown> = {}) => ({
  user: { id: 'u1', organizationId: HOME } as unknown as IUserDocument,
  url: '/api/help/chat',
  headers: account === undefined ? {} : { 'x-billing-account': account },
  ...extra,
});

beforeEach(() => {
  vi.resetAllMocks();
  h.findAccessibleById.mockImplementation(async (_user, id) => ({ id }));
  h.findById.mockImplementation(async id => ({ id }));
  h.findMembershipOrgIds.mockResolvedValue([HOME]);
});

describe('resolveRequestPayer', () => {
  it('bills the user when Personal is selected, without an org lookup', async () => {
    await expect(resolveRequestPayer(request('personal'))).resolves.toBeUndefined();
    expect(h.findAccessibleById).not.toHaveBeenCalled();
  });

  it('bills a selected org the caller belongs to', async () => {
    await expect(resolveRequestPayer(request(OTHER))).resolves.toBe(OTHER);
  });

  it.each([false, true])('bills the user once they left the saved payer, platform admin: %s', async isAdmin => {
    h.findMembershipOrgIds.mockResolvedValue([OTHER]);
    const req = { ...request(), user: { id: 'u1', organizationId: HOME, isAdmin } as unknown as IUserDocument };
    await expect(resolveRequestPayer(req)).resolves.toBeUndefined();
  });

  it('refuses a selected org the caller does not belong to instead of falling back', async () => {
    h.findAccessibleById.mockResolvedValue(null);
    await expect(resolveRequestPayer(request(OTHER))).rejects.toMatchObject({ statusCode: 403 });
  });

  it.each([undefined, '', '  '])('keeps the home org when the header is %j', async account => {
    await expect(resolveRequestPayer(request(account))).resolves.toBe(HOME);
  });

  it.each([
    ['another org', OTHER, OTHER],
    ['personal', null, undefined],
  ])('lets an explicit value of %s win over the header', async (_label, explicit, expected) => {
    await expect(resolveRequestPayer(request('c'.repeat(24)), explicit)).resolves.toBe(expected);
    expect(h.findAccessibleById).not.toHaveBeenCalled();
  });

  it.each([
    [{ billingOwnerType: CreditHolderType.Organization, organizationId: HOME }, HOME],
    [{ billingOwnerType: CreditHolderType.User, organizationId: HOME }, undefined],
  ])('ignores the header for the API key %j', async (apiKeyInfo, expected) => {
    await expect(resolveRequestPayer(request(OTHER, { apiKeyInfo }))).resolves.toBe(expected);
    expect(h.findAccessibleById).not.toHaveBeenCalled();
  });

  it('looks membership up once per request, however many checks ask', async () => {
    const req = request(OTHER);
    await Promise.all([resolveRequestPayer(req), resolveRequestPayer(req)]);
    await resolveRequestPayer(req);
    expect(h.findAccessibleById).toHaveBeenCalledOnce();
  });

  it('reads an org the caller can no longer use as no selection in a lookup, but surfaces a failed read', async () => {
    h.findAccessibleById.mockResolvedValue(null);
    await expect(resolveSelectedBillingOrgId(request(OTHER), { audit: false })).resolves.toBeUndefined();
    h.findAccessibleById.mockRejectedValue(new Error('db down'));
    await expect(resolveSelectedBillingOrgId(request(OTHER), { audit: false })).rejects.toThrow('db down');
  });

  it.each([
    ['personal', undefined],
    [OTHER, OTHER],
    [undefined, HOME],
  ])('settledRequestPayer repeats the payer settled for the selection %s', async (account, expected) => {
    const req = request(account);
    await resolveRequestPayer(req);
    expect(settledRequestPayer(req)).toBe(expected);
    expect(settledRequestPayer(req, null)).toBeUndefined();
  });

  it('audits an admin once per request, and not for a lookup that spends nothing', async () => {
    const admin = { user: { id: 'u1', isAdmin: true, organizationId: HOME } };
    await resolveSelectedBillingOrgId(request(OTHER, admin), { audit: false });
    expect(h.audit).not.toHaveBeenCalled();

    const req = request(OTHER, admin);
    await resolveRequestPayer(req);
    await resolveRequestPayer(req);
    expect(h.audit).toHaveBeenCalledExactlyOnceWith(req, OTHER);
  });
});
