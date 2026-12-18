import {
  dataLakeAccessGrantRepository,
  dataLakeGrantOfferRepository,
  dataLakeRepository,
  organizationRepository,
  userRepository,
} from '@bike4mind/database';
import { lakeConfigAuditDb } from '@bike4mind/server-utils/dataLakes/lakeConfigAuditDb';

/**
 * The `db` half of every lake grant-offer service's adapters, shared by the grants door and the
 * recipient routes so none of them can forget the audit repos. Same shape as `lakeOwnershipOfferDb`.
 */
export const lakeGrantOfferDb = Object.freeze({
  dataLakes: dataLakeRepository,
  dataLakeAccessGrants: dataLakeAccessGrantRepository,
  users: userRepository,
  organizations: organizationRepository,
  grantOffers: dataLakeGrantOfferRepository,
  ...lakeConfigAuditDb,
});
