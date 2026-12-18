import { creditTransactionRepository } from '@bike4mind/database/models/billing/CreditTransactionModel';
import { organizationRepository } from '@bike4mind/database/models/infra/admin/OrganizationModel';
import { userRepository } from '@bike4mind/database/models/auth/UserModel';
import type { OperationalBillingAdapters } from '@bike4mind/services';
import { activePlanResolver } from '../entitlements/activeSubscriptions';
import { keySpendMeterDb } from './keySpendMeter';

/** What a chat host wires as `db.operationalBilling` so tool-internal operational spend can debit. */
export const operationalBillingAdapters: OperationalBillingAdapters = {
  creditTransactions: creditTransactionRepository,
  users: userRepository,
  organizations: organizationRepository,
  activePlans: activePlanResolver,
  keySpend: keySpendMeterDb,
};
