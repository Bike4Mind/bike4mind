import { RegInviteSource, type IRegInviteDocument } from '@bike4mind/common';
import { grantPackageRepository, registrationInviteRepository, User } from '@bike4mind/database';
import { deriveInviteState } from '@server/invites/delegatedInvites';
import { baseApi } from '@server/middlewares/baseApi';

const MAX_MINE = 100;

const handler = baseApi({ auth: 'jwtOnly' }).get(async (req, res) => {
  const now = new Date();
  const invites = (await registrationInviteRepository.find(
    { userId: req.user.id, source: RegInviteSource.delegated },
    { sort: { createdAt: -1, _id: -1 }, limit: MAX_MINE }
  )) as IRegInviteDocument[];

  const emails = invites.map(invite => invite.email).filter((email): email is string => Boolean(email));
  const joined = new Set(
    emails.length
      ? (
          await User.find({ email: { $in: emails } })
            .collation({ locale: 'en', strength: 2 })
            .select('email')
            .lean<Array<{ email: string }>>()
        ).map(u => u.email.toLowerCase())
      : []
  );
  const packageIds = Array.from(
    new Set(invites.map(invite => invite.grantPackageId).filter((id): id is string => Boolean(id)))
  );
  const packages = new Map(
    (await Promise.all(packageIds.map(id => grantPackageRepository.findById(id)))).flatMap(pkg =>
      pkg ? [[pkg.id, pkg] as const] : []
    )
  );

  // The code is shown once, in the send response, and is never listed again.
  const data = invites.map(invite => ({
    id: invite.id,
    email: invite.email ?? null,
    state: deriveInviteState(invite, joined, now),
    grantPackageId: invite.grantPackageId ?? null,
    packageName: (invite.grantPackageId && packages.get(invite.grantPackageId)?.name) || null,
    sentByAdmin: Boolean(invite.sentByAdminId),
    createdAt: invite.createdAt,
    expiresAt: invite.expiresAt ?? null,
  }));
  res.status(200).json({ data });
});

export default handler;
