import { registerIntegrationAuditNames } from '@bike4mind/database/models/infra/integrations/IntegrationAuditLogModel';
import { Logger } from '@bike4mind/observability';
import { premiumIntegrationAuditNames } from '../premium-generated/premiumIntegrationAuditNames.generated';

// Side-effect module: import it before any audit-log write or name check that must see overlay names.
const registration = registerIntegrationAuditNames(premiumIntegrationAuditNames);
if (registration.invalid > 0) {
  Logger.warn('Dropped contributed integration audit names that are not valid names', registration);
}
