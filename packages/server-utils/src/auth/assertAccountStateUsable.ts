import { accountSuspendedError } from '@bike4mind/common';
import {
  accountBlockReasons,
  ACCOUNT_DISPUTE_PENDING_MESSAGE,
  ACCOUNT_SUSPENDED_MESSAGE,
  PERSONA_EXPIRED_MESSAGE,
  isPersonaExpired,
} from '@bike4mind/services/userService/accountState';
import { ForbiddenError } from '../utils/errors';

export function assertAccountStateUsable(user: Parameters<typeof accountBlockReasons>[0]): void {
  switch (accountBlockReasons(user)[0]) {
    case 'banned':
      throw accountSuspendedError(user.suspensionReasonCategory);
    case 'disputePending':
      throw new ForbiddenError(ACCOUNT_DISPUTE_PENDING_MESSAGE);
    case 'suspended':
      throw new ForbiddenError(ACCOUNT_SUSPENDED_MESSAGE);
    default:
      break;
  }
  if (isPersonaExpired(user)) throw new ForbiddenError(PERSONA_EXPIRED_MESSAGE);
}
