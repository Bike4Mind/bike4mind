import { emailTemplateRepository, withTransaction } from '@bike4mind/database';
import type { IEmailTemplateDocument } from '@bike4mind/common';
import { ConflictError } from '@bike4mind/server-utils/utils/errors';

/**
 * A save's transaction can only see campaigns already attached in its snapshot.
 * Serialize an attachment with the save by writing to their shared template.
 */
export async function withNewsletterTemplateAttachment<T>(
  template: Pick<IEmailTemplateDocument, 'id' | 'newsletterIssueId'> | null,
  attach: () => Promise<T>
): Promise<T> {
  if (!template?.newsletterIssueId) return attach();

  return withTransaction(async () => {
    const attached = await attach();
    if (attached === null) return attached;
    if (!(await emailTemplateRepository.lockNewsletterAttachment(template.id))) {
      throw new ConflictError('The newsletter template changed while the campaign was being saved. Try again.');
    }
    return attached;
  });
}
