import { RegInviteSource, ConflictError, type IRegInviteDocument } from '@bike4mind/common';
import { packageInviterAssignmentRepository, registrationInviteRepository } from '@bike4mind/database';
import { BadRequestError, NotFoundError } from '@bike4mind/server-utils/utils/errors';
import { baseApi } from '@server/middlewares/baseApi';

const handler = baseApi({ auth: 'jwtOnly' }).post(async (req, res) => {
  const { id } = req.query as { id?: string };
  if (!id) throw new BadRequestError('Invite id required');

  const invite = (await registrationInviteRepository.findById(id)) as IRegInviteDocument | null;
  // A foreign or non-delegated invite reads as missing, so ids of other people's invites are not probeable.
  if (!invite || invite.userId !== req.user.id || invite.source !== RegInviteSource.delegated) {
    throw new NotFoundError('Invite not found');
  }
  if (
    invite.grantPackageId &&
    !(await packageInviterAssignmentRepository.findLive(req.user.id, invite.grantPackageId))
  ) {
    throw new NotFoundError('Invite not found');
  }

  // Conditional on still being open, so a cancel cannot undo a claim that just landed.
  if (!(await registrationInviteRepository.closeIfOpen(invite.id, new Date(), { cancelled: true }))) {
    throw new ConflictError('This invite is no longer open');
  }
  res.status(200).json({ id: invite.id, state: 'cancelled' });
});

export default handler;
