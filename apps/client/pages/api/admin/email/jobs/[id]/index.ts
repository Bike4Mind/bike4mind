import { emailJobRepository } from '@bike4mind/database';
import {
  ApiKeyScope,
  EmailJobOverallStatus,
  emailComputedVariablesSchema,
  emailJobVariablesSchema,
  findEmailVariableKeyConflicts,
} from '@bike4mind/common';
import { adminApi } from '@server/middlewares/adminApi';
import { BadRequestError, NotFoundError } from '@bike4mind/server-utils/utils/errors';
import { z } from 'zod';
import { jobVariablesToRecord } from '@bike4mind/server-utils/email/renderCampaign';
import { definedKeys, recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';

// Reaches `BaseRepository.update` -> `$set`, so these cast before validators run. `isTestMode`
// and the `recipientFilter` booleans are Boolean-typed (throw `CastError kind='Boolean'` on 2,
// {} or []), and `testEmailAddresses` plus the filter's four id arrays are `[String]` (throw on
// an object element). `variables` is a `Map<String>`: a non-object there raises a TypeError
// rather than a CastError, so it answers 500 both before and after the narrowing -- validating
// it here is an improvement, not a regression fix, and is included because it is the same body.
const recipientFilterSchema = z.object({
  all: z.boolean().optional(),
  allUsers: z.boolean().optional(),
  allSubscribers: z.boolean().optional(),
  userIds: z.array(z.string()).optional(),
  subscriberIds: z.array(z.string()).optional(),
  specificEmails: z.array(z.string()).optional(),
  tags: z.array(z.string()).optional(),
});

const updateBodySchema = z.object({
  name: z.string().optional(),
  subject: z.string().optional(),
  variables: emailJobVariablesSchema.optional(),
  computedVariables: emailComputedVariablesSchema.optional(),
  recipientFilter: recipientFilterSchema.optional(),
  isTestMode: z.boolean().optional(),
  testEmailAddresses: z.array(z.string()).optional(),
});

const handler = adminApi({
  adminPermissions: { GET: 'support:read', PUT: 'settings:manage' },
  requiredScopes: [ApiKeyScope.ADMIN],
})
  .get(async (req, res) => {
    const { id } = req.query as { id: string };

    const job = await emailJobRepository.findById(id);
    if (!job) {
      throw new NotFoundError('Job not found');
    }

    return res.json(job);
  })
  .put(async (req, res) => {
    const { id } = req.query as { id: string };

    const existing = await emailJobRepository.findById(id);
    if (!existing) {
      throw new NotFoundError('Job not found');
    }

    // Only block updates while actively sending (reusable campaigns can be edited anytime otherwise)
    if (existing.overallStatus === EmailJobOverallStatus.SENDING) {
      throw new BadRequestError('Cannot update campaign while sending is in progress');
    }

    const parsedBody = updateBodySchema.safeParse(req.body);
    if (!parsedBody.success) {
      throw new BadRequestError('Invalid request body');
    }
    const { name, subject, variables, computedVariables, recipientFilter, isTestMode, testEmailAddresses } =
      parsedBody.data;
    // A partial update is checked against the stored half it leaves in place.
    const conflicts = findEmailVariableKeyConflicts(
      variables ?? jobVariablesToRecord(existing.variables),
      computedVariables ?? existing.computedVariables
    );
    if (conflicts.length > 0) {
      throw new BadRequestError(`Variable set both as a value and as a computed rule: ${conflicts.join(', ')}`);
    }

    const updated = await emailJobRepository.update({
      id,
      ...(name !== undefined && { name }),
      ...(subject !== undefined && { subject }),
      ...(variables !== undefined && { variables }),
      ...(computedVariables !== undefined && { computedVariables }),
      ...(recipientFilter !== undefined && { recipientFilter }),
      ...(isTestMode !== undefined && { isTestMode }),
      ...(testEmailAddresses !== undefined && { testEmailAddresses }),
    });

    await recordAdminActionFromRequest(req, {
      action: 'email.job.updated',
      target: { kind: 'settings', id, displayName: updated?.name ?? existing.name },
      summary: `updated email job ${updated?.name ?? existing.name}`,
      details: {
        updatedFields: definedKeys(parsedBody.data),
      },
    });

    return res.json(updated);
  });

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
