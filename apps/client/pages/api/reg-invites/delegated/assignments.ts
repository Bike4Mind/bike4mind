import { grantPackageUserTags } from '@bike4mind/common';
import {
  grantPackageRepository,
  packageInviterAssignmentRepository,
  registrationInviteRepository,
} from '@bike4mind/database';
import { baseApi } from '@server/middlewares/baseApi';

const handler = baseApi({ auth: 'jwtOnly' }).get(async (req, res) => {
  const now = new Date();
  const assignments = await packageInviterAssignmentRepository.listLiveForUser(req.user.id);
  const rows = await Promise.all(
    assignments.map(async assignment => {
      const [pkg, pendingCount] = await Promise.all([
        grantPackageRepository.findById(assignment.grantPackageId),
        registrationInviteRepository.countPendingDelegated(req.user.id, assignment.grantPackageId, now),
      ]);
      return { assignment, pkg, pendingCount };
    })
  );
  // A package that is gone, inactive, expired or without a pending cap cannot send, so it is not offered.
  const data = rows
    .filter(
      ({ pkg }) =>
        pkg && pkg.active && pkg.inviterDefaultPendingCap != null && !(pkg.expiresAt && new Date(pkg.expiresAt) <= now)
    )
    .map(({ assignment, pkg, pendingCount }) => ({
      id: assignment.id,
      package: { id: pkg!.id, name: pkg!.name, tags: grantPackageUserTags(pkg!) },
      pendingCap: assignment.pendingCap,
      pendingCount,
    }));
  res.status(200).json({ data });
});

export default handler;
