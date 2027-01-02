import type { ISessionAgentConfigDocument, ScheduledWorkAccounts } from '@bike4mind/common';

/** A config as anyone with session access may see it: without the accounts its last editor runs it on. */
export function toSessionAgentConfigView({
  payerOrganizationId: _payer,
  workingOrganizationId: _working,
  ...config
}: ISessionAgentConfigDocument): Omit<ISessionAgentConfigDocument, keyof ScheduledWorkAccounts> {
  return config;
}
