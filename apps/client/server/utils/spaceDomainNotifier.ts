import * as spaceService from '@bike4mind/services/spaceService';
import { userRepository } from '@bike4mind/database/models/auth/UserModel';
import { queuedMailer } from '@bike4mind/server-utils/utils/mailer/queuedMailer';

/** Tell a Space owner the Space lost a domain to an org. Call after the release commits; never throws. */
export async function notifySpaceDomainReleasedByEmail(
  ownerUserId: string,
  spaceName: string,
  domain: string,
  logger?: { warn(msg: string, meta: unknown): void }
): Promise<void> {
  await spaceService.notifySpaceDomainReleased(
    { ownerUserId, spaceName, domain },
    { db: { users: userRepository }, mailer: queuedMailer, logger }
  );
}
