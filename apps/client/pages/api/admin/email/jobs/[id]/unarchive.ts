import { emailJobRepository } from '@bike4mind/database';
import { ApiKeyScope, EMAIL_CAMPAIGNS_MANAGE } from '@bike4mind/common';
import { adminApi } from '@server/middlewares/adminApi';
import { NotFoundError } from '@bike4mind/server-utils/utils/errors';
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
  if (!job.archivedAt) {
    return res.json({ success: true, archivedAt: job.archivedAt ?? null });
  }

  const restored = await emailJobRepository.unarchive(id);
  if (!restored) {
    throw new NotFoundError('Job not found');
  }

  await recordAdminActionFromRequest(req, {
    action: 'email.job.unarchived',
    target: { kind: 'settings', id, displayName: restored.name },
    summary: `unarchived email job ${restored.name}`,
  });

  return res.json({ success: true, archivedAt: restored.archivedAt ?? null });
});

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
