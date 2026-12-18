import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockRetrieve = vi.fn();
const mockFindUser = vi.fn();
const mockFindOrg = vi.fn();

vi.mock('stripe', () => ({
  default: class {
    customers = { retrieve: (...args: unknown[]) => mockRetrieve(...args) };
  },
}));
vi.mock('../../utils/config', () => ({ Config: { STAGE: 'this-stage', STRIPE_SECRET_KEY: 'sk_test_123' } }));
vi.mock('@bike4mind/common', () => ({ isPlaceholderValue: () => false }));
vi.mock('@bike4mind/database/models/auth/UserModel', () => ({
  userRepository: { findByStripeCustomerId: (...args: unknown[]) => mockFindUser(...args) },
}));
vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', () => ({
  organizationRepository: { findByStripeCustomerId: (...args: unknown[]) => mockFindOrg(...args) },
}));

import { shouldKeepCustomer } from './stripe';

describe('shouldKeepCustomer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFindUser.mockResolvedValue(null);
    mockFindOrg.mockResolvedValue(null);
  });

  it('keeps a customer Stripe already deleted', async () => {
    mockRetrieve.mockResolvedValue({ id: 'cus_1', deleted: true });
    expect(await shouldKeepCustomer('cus_1')).toBe(true);
  });

  it('keeps a customer created by another stage without looking up owners', async () => {
    mockRetrieve.mockResolvedValue({ id: 'cus_1', metadata: { type: 'Organization', stage: 'other-stage' } });
    expect(await shouldKeepCustomer('cus_1')).toBe(true);
    expect(mockFindUser).not.toHaveBeenCalled();
    expect(mockFindOrg).not.toHaveBeenCalled();
  });

  it('keeps a legacy customer with no stage', async () => {
    mockRetrieve.mockResolvedValue({ id: 'cus_1', metadata: {} });
    expect(await shouldKeepCustomer('cus_1')).toBe(true);
  });

  it('keeps a customer from this stage that a user owns', async () => {
    mockRetrieve.mockResolvedValue({ id: 'cus_1', metadata: { type: 'User', stage: 'this-stage' } });
    mockFindUser.mockResolvedValue({ id: 'user_1' });
    expect(await shouldKeepCustomer('cus_1')).toBe(true);
  });

  it('reports an unowned user customer from this stage as gone', async () => {
    mockRetrieve.mockResolvedValue({ id: 'cus_1', metadata: { type: 'User', stage: 'this-stage' } });
    expect(await shouldKeepCustomer('cus_1')).toBe(false);
  });

  it('reports an unowned organization customer from this stage as gone', async () => {
    mockRetrieve.mockResolvedValue({ id: 'cus_1', metadata: { type: 'Organization', stage: 'this-stage' } });
    expect(await shouldKeepCustomer('cus_1')).toBe(false);
    expect(mockFindOrg).toHaveBeenCalledWith('cus_1');
  });
});
