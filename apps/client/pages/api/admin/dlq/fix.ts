import { z } from 'zod';
import { adminApi } from '@server/middlewares/adminApi';
import { attachDlqFix } from '@bike4mind/server-utils/admin/dlq/fixLink';
import { BadRequestError } from '@bike4mind/server-utils/utils/errors';
import { recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';

const bodySchema = z.object({
  queue: z.string().min(1).max(256),
  message: z.string().min(1).max(256),
  prUrl: z.string().trim().min(1).max(300),
});

const handler = adminApi({ auth: 'jwtOnly', adminPermissions: { POST: 'settings:manage' } }).post(async (req, res) => {
  const body = bodySchema.parse(req.body);
  if (!req.user) throw new BadRequestError('Sign in again to attach a fix');
  const result = await attachDlqFix({
    queueLabel: body.queue,
    messageId: body.message,
    prUrl: body.prUrl,
    attachedBy: req.user.id,
  });
  await recordAdminActionFromRequest(req, {
    action: 'ops.dlq.fix.attached',
    target: { kind: 'system', id: body.queue, displayName: 'DLQ triage' },
    summary: 'attached a fix pull request to a recorded dead-letter bug',
    details: {
      queueLabel: body.queue,
      messageId: body.message,
      failureSignature: result.signature,
      repository: result.repository,
      pullNumber: result.pullNumber,
      fixVerification: result.fixVerification,
      previousFix: result.previousFix,
    },
  });
  return res.json(result);
});

export const config = { api: { externalResolver: true } };
export default handler;
