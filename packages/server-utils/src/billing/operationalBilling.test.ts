import { describe, expect, it, vi } from 'vitest';

vi.mock('@bike4mind/database/models/billing/CreditTransactionModel', () => ({ creditTransactionRepository: {} }));
vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', () => ({ organizationRepository: {} }));
vi.mock('@bike4mind/database/models/auth/UserModel', () => ({ userRepository: {} }));
vi.mock('../entitlements/activeSubscriptions', () => ({ activePlanResolver: {} }));

import { keySpendMeterDb } from './keySpendMeter';
import { operationalBillingAdapters } from './operationalBilling';

describe('operationalBillingAdapters', () => {
  it('meters operational spend onto the API key through the shared key spend meter', () => {
    expect(operationalBillingAdapters.keySpend).toBe(keySpendMeterDb);
  });
});
