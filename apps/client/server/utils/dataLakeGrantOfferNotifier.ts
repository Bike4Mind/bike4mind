import { dataLakeService } from '@bike4mind/services';
import type { DataLakeGrantOfferRole } from '@bike4mind/common';
import { dataLakeRepository, userRepository } from '@bike4mind/database';
import type { Logger } from '@bike4mind/observability';
import { queuedMailer } from '@bike4mind/server-utils/utils/mailer/queuedMailer';

export interface LakeGrantOfferEmailEvent {
  kind: dataLakeService.GrantOfferEmailKind;
  /** Who receives THIS email: the recipient on `offered`, the offerer on an outcome. */
  toUserId: string;
  dataLakeId: string;
  role: DataLakeGrantOfferRole;
  counterpartName?: string;
  expiresAt?: Date;
}

interface NotifierPorts {
  logger?: Logger;
  mailer?: { sendEmail: (to: string, data: { subject: string; html: string }) => Promise<unknown> };
  users?: { findById: (id: string) => Promise<{ email?: string | null } | null> };
  lakes?: { findById: (id: string) => Promise<{ name: string } | null> };
}

/**
 * Send one grant-offer email. Best-effort and called after commit, so a mail failure never fails
 * the operation; the two misses the mailer cannot see (no address, lake gone) are logged.
 */
export const sendLakeGrantOfferEmail = async (
  event: LakeGrantOfferEmailEvent,
  { logger, mailer: mail = queuedMailer, users = userRepository, lakes = dataLakeRepository }: NotifierPorts = {}
): Promise<void> => {
  try {
    const [user, lake] = await Promise.all([users.findById(event.toUserId), lakes.findById(event.dataLakeId)]);
    if (!user?.email || !lake) {
      logger?.warn?.('[dataLakes] grant offer email skipped', {
        kind: event.kind,
        toUserId: event.toUserId,
        dataLakeId: event.dataLakeId,
        reason: !lake ? 'lake-missing' : 'no-address',
      });
      return;
    }
    const content = dataLakeService.renderGrantOfferEmail({
      kind: event.kind,
      lakeName: lake.name,
      role: event.role,
      ...(event.counterpartName ? { counterpartName: event.counterpartName } : {}),
      ...(event.expiresAt ? { expiresAt: event.expiresAt } : {}),
    });
    await mail.sendEmail(user.email, { subject: content.subject, html: content.html });
  } catch (err) {
    logger?.warn?.('[dataLakes] grant offer email failed', {
      kind: event.kind,
      toUserId: event.toUserId,
      dataLakeId: event.dataLakeId,
      err,
    });
  }
};
