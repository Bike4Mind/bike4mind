import { emailJobRepository } from '@bike4mind/database';
import { ApiKeyScope, EMAIL_CAMPAIGNS_MANAGE, EmailJobOverallStatus } from '@bike4mind/common';
import { adminApi } from '@server/middlewares/adminApi';
import { BadRequestError, NotFoundError } from '@bike4mind/server-utils/utils/errors';
import { recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';

const handler = adminApi({
  auth: 'jwtOnly',
  adminPermissions: { POST: EMAIL_CAMPAIGNS_MANAGE },
  requiredScopes: [ApiKeyScope.ADMIN, ApiKeyScope.EMAIL_CAMPAIGNS_WRITE],
}).post(async (req, res) => {
  const { id } = req.query as { id: string };

  const job = await emailJobRepository.findById(id);
  if (!job) {
    throw new NotFoundError('Job not found');
  }
  if (job.archivedAt) {
    return res.json({ success: true, archivedAt: job.archivedAt ?? null });
  }

  const archived = await emailJobRepository.archive(id, req.user.id);
  if (!archived) {
    const current = await emailJobRepository.findById(id);
    if (!current) {
      throw new NotFoundError('Job not found');
    }
    throw new BadRequestError(
      current.overallStatus === EmailJobOverallStatus.DRAFT
        ? 'This campaign was never sent. Delete it instead.'
        : 'This campaign is sending or scheduled. Cancel it first.'
    );
  }

  await recordAdminActionFromRequest(req, {
    action: 'email.job.archived',
    target: { kind: 'settings', id, displayName: archived.name },
    summary: `archived email job ${archived.name}`,
  });

  return res.json({ success: true, archivedAt: archived.archivedAt ?? null });
});

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
