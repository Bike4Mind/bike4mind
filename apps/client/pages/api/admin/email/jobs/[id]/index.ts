import { isDeepStrictEqual } from 'node:util';
import {
  emailJobRepository,
  emailSendAttemptRepository,
  emailTemplateRepository,
  withTransaction,
} from '@bike4mind/database';
import { withNewsletterTemplateAttachment } from '@server/email/withNewsletterTemplateAttachment';
import {
  ApiKeyScope,
  EMAIL_CAMPAIGNS_MANAGE,
  EMAIL_CAMPAIGNS_READ,
  EmailJobOverallStatus,
  EmailJobStatus,
  EmailRecipientFilterSchema,
  emailComputedVariablesSchema,
  emailJobVariablesSchema,
  findEmailVariableKeyConflicts,
} from '@bike4mind/common';
import { adminApi } from '@server/middlewares/adminApi';
import { BadRequestError, ConflictError, NotFoundError } from '@bike4mind/server-utils/utils/errors';
import { z } from 'zod';
import { campaignSubjectSource } from '@bike4mind/server-utils/email/campaignContent';
import { jobVariablesToRecord } from '@bike4mind/server-utils/email/renderCampaign';
import { recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
import {
  assertMayChangeLiveCampaignContent,
  campaignSenderOf,
} from '@bike4mind/server-utils/email/campaignSendSafeguards';
import { jobResponseFor } from '@bike4mind/server-utils/email/campaignRedaction';

// Reaches `BaseRepository.update` -> `$set`, so these cast before validators run. `isTestMode`
// and the `recipientFilter` booleans are Boolean-typed (throw `CastError kind='Boolean'` on 2,
// {} or []), and `testEmailAddresses` plus the filter's four id arrays are `[String]` (throw on
// an object element). `variables` is a `Map<String>`: a non-object there raises a TypeError
// rather than a CastError, so it answers 500 both before and after the narrowing -- validating
// it here is an improvement, not a regression fix, and is included because it is the same body.
// The recipient filter is the shared EmailRecipientFilterSchema, which also checks the addresses.
const updateBodySchema = z.object({
  name: z.string().optional(),
  templateId: z
    .string()
    .regex(/^[a-f0-9]{24}$/i)
    .optional(),
  // '' clears the override, so the template's own subject is sent.
  subject: z.string().optional(),
  variables: emailJobVariablesSchema.optional(),
  computedVariables: emailComputedVariablesSchema.optional(),
  recipientFilter: EmailRecipientFilterSchema.optional(),
  isTestMode: z.boolean().optional(),
  testEmailAddresses: z.array(z.string()).optional(),
});

// From schedule until the orchestrator has read the job, the audience and test mode are the ones the
// send checks confirmed (campaignSendSafeguards), so they cannot change underneath them.
const AUDIENCE_LOCKED_STATUSES: ReadonlySet<EmailJobStatus> = new Set([
  EmailJobStatus.SCHEDULED,
  EmailJobStatus.QUEUED,
  EmailJobStatus.PROCESSING,
]);

// Once queued the worker re-reads the job per batch, so a content edit would split one send across versions.
const CONTENT_LOCKED_STATUSES: ReadonlySet<EmailJobStatus> = new Set([
  EmailJobStatus.QUEUED,
  EmailJobStatus.PROCESSING,
]);

function sameVariables(a: Record<string, string>, b: Record<string, string>): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(k => Object.hasOwn(b, k) && a[k] === b[k]);
}

type ComputedRule = { key: string; kind: string; offsetHours: number };

// Rule order does not change the render, so compare by key.
function sameComputedVariables(next: ComputedRule[], stored: ComputedRule[] | null | undefined): boolean {
  const byKey = new Map((stored ?? []).map(r => [r.key, r]));
  return (
    next.length === byKey.size &&
    next.every(r => {
      const s = byKey.get(r.key);
      return s !== undefined && s.kind === r.kind && s.offsetHours === r.offsetHours;
    })
  );
}

const handler = adminApi({
  adminPermissions: { GET: EMAIL_CAMPAIGNS_READ, PUT: EMAIL_CAMPAIGNS_MANAGE, DELETE: EMAIL_CAMPAIGNS_MANAGE },
  requiredScopes: [ApiKeyScope.ADMIN, ApiKeyScope.EMAIL_CAMPAIGNS_WRITE],
})
  .get(async (req, res) => {
    const { id } = req.query as { id: string };

    const job = await emailJobRepository.findById(id);
    if (!job) {
      throw new NotFoundError('Job not found');
    }

    return res.json(jobResponseFor(req, job));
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

    const savedVariables = jobVariablesToRecord(existing.variables);
    const savedComputedVariables = (existing.computedVariables ?? []).map(({ key, kind, offsetHours }) => ({
      key,
      kind,
      offsetHours,
    }));
    const body: unknown = req.body;
    // A saved variable may predate the current reserved keys. Exact echoes from the editor can be
    // skipped, while new or changed values still go through the strict schema below.
    const update =
      body && typeof body === 'object' && !Array.isArray(body)
        ? {
            ...body,
            ...('variables' in body && isDeepStrictEqual(body.variables, savedVariables) && { variables: undefined }),
            ...('computedVariables' in body &&
              isDeepStrictEqual(body.computedVariables, savedComputedVariables) && {
                computedVariables: undefined,
              }),
          }
        : body;
    const parsedBody = updateBodySchema.safeParse(update);
    if (!parsedBody.success) {
      const issue = parsedBody.error.issues[0];
      const where = issue?.path.length ? `${issue.path.join('.')}: ` : '';
      throw new BadRequestError(`Invalid request body: ${where}${issue?.message ?? 'invalid value'}`);
    }
    const { name, templateId, subject, variables, computedVariables, recipientFilter, isTestMode, testEmailAddresses } =
      parsedBody.data;
    // A partial update is checked against the stored half it leaves in place.
    const conflicts = findEmailVariableKeyConflicts(
      variables ?? savedVariables,
      computedVariables ?? savedComputedVariables
    );
    if (conflicts.length > 0) {
      throw new BadRequestError(`Variable set both as a value and as a computed rule: ${conflicts.join(', ')}`);
    }

    // The worker renders the subject and both variable sets at send time, so changing any of them on a
    // scheduled job changes what was approved. The editor sends them on every save, so only a value that
    // differs from the stored one counts.
    // Unchanged content fields are also left out of the write, so a metadata save cannot put back a stale
    // copy over a content save that landed after this request read the job.
    const subjectChanged =
      subject !== undefined && campaignSubjectSource(subject, '') !== campaignSubjectSource(existing.subject, '');
    const variablesChanged = variables !== undefined && !sameVariables(variables, savedVariables);
    const computedChanged =
      computedVariables !== undefined && !sameComputedVariables(computedVariables, savedComputedVariables);
    const changesContent = subjectChanged || variablesChanged || computedChanged;
    if (changesContent && AUDIENCE_LOCKED_STATUSES.has(existing.status)) {
      assertMayChangeLiveCampaignContent(campaignSenderOf(req));
    }

    const changesTemplate = templateId !== undefined && templateId !== existing.templateId;
    // The template's category decides who may receive it, so a new template changes the send target too.
    const changesSendTarget =
      changesTemplate || recipientFilter !== undefined || isTestMode !== undefined || testEmailAddresses !== undefined;
    if (changesSendTarget && AUDIENCE_LOCKED_STATUSES.has(existing.status)) {
      throw new BadRequestError(
        existing.status === EmailJobStatus.SCHEDULED
          ? 'Cancel the schedule to change the template, audience or test mode of a scheduled campaign'
          : 'Cannot change the template, audience or test mode while the campaign is being queued'
      );
    }

    if (changesContent && CONTENT_LOCKED_STATUSES.has(existing.status)) {
      throw new BadRequestError('Cannot change the subject or variables while the campaign is being sent');
    }

    const template = changesTemplate ? await emailTemplateRepository.findById(templateId) : null;
    if (changesTemplate && !template) {
      throw new NotFoundError('Template not found');
    }

    const changes = {
      ...(name !== undefined && { name }),
      ...(template && { templateId: template.id, category: template.category }),
      ...(subjectChanged && { subject }),
      ...(variablesChanged && { variables }),
      ...(computedChanged && { computedVariables }),
      ...(recipientFilter !== undefined && { recipientFilter }),
      ...(isTestMode !== undefined && { isTestMode }),
      ...(testEmailAddresses !== undefined && { testEmailAddresses }),
    };
    const guardWrite = changesContent || changesSendTarget;
    const updated = guardWrite
      ? await withNewsletterTemplateAttachment(template, () => emailJobRepository.updateIfCurrent(existing, changes))
      : await emailJobRepository.update({ id, ...changes });
    if (guardWrite && !updated) {
      throw new ConflictError('The campaign changed while it was being saved. Reload it before saving again.');
    }

    await recordAdminActionFromRequest(req, {
      action: 'email.job.updated',
      target: { kind: 'settings', id, displayName: updated?.name ?? existing.name },
      summary: `updated email job ${updated?.name ?? existing.name}`,
      details: {
        updatedFields: Object.keys(changes).filter(key => key !== 'category'),
      },
    });

    return res.json(updated && jobResponseFor(req, updated));
  })
  .delete(async (req, res) => {
    const { id } = req.query as { id: string };

    const job = await emailJobRepository.findById(id);
    if (!job) {
      throw new NotFoundError('Job not found');
    }

    const outcome = await withTransaction(async () => {
      if (await emailSendAttemptRepository.hasRealAttempts([id])) return 'sent';
      if (!(await emailJobRepository.deleteIfIdle(id))) return 'active';
      await recordAdminActionFromRequest(req, {
        action: 'email.job.deleted',
        target: { kind: 'settings', id, displayName: job.name },
        summary: `deleted email job ${job.name}`,
        details: { templateId: job.templateId },
      });
      return 'deleted';
    });

    if (outcome === 'sent') {
      throw new BadRequestError('This campaign has been sent, so it cannot be deleted. Archive it instead.');
    }
    if (outcome === 'active') {
      if (!(await emailJobRepository.findById(id))) {
        throw new NotFoundError('Job not found');
      }
      throw new BadRequestError('This campaign is sending or scheduled. Cancel it first.');
    }
    return res.json({ success: true });
  });

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
