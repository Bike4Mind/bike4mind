import type { AdminErasureCollection } from '@bike4mind/common';
import { User, adminAuditLogRepository, mongoose } from '@bike4mind/database';
import { adminAuditService } from '@bike4mind/services';
import { erasureEmailsHash, erasureKeyId } from '../privacy/erasureHash';
import { ACCOUNT_EMAIL_COLLATION, accountsHoldingEmailsFilter } from './accountSubject';
import { emailOnlyDataSubject, normaliseEmail, type DataSubject } from './dataSubject';
import { erasureRegistry } from './erasureRegistry';
import { DATA_HOLDER_REGISTRY } from './registry/index';
import { assertErasableWithoutAccount } from './subjectErasureExecutor';
import { assertEveryModelClassified } from './subjectMatcher';
import { SubjectRecordExport, type ExportedRecord } from './subjectRecordExport';

/**
 * A data subject request from someone with no account, named by email alone: only records keyed by
 * email (`matchBy: 'email'`) are reached. Run by packages/scripts/src/email-data-subject.ts.
 */

/**
 * Ids of the accounts whose current or previous address is one of `emails`. Their requests go through
 * the account's own export or erasure, which also reaches what is keyed by user id.
 */
export async function findAccountsWithEmails(emails: readonly string[]): Promise<string[]> {
  const normalised = [...new Set(emails.map(normaliseEmail))].filter(email => email.length > 0);
  const accounts = await User.find(accountsHoldingEmailsFilter(normalised), { _id: 1 })
    .collation(ACCOUNT_EMAIL_COLLATION)
    .setOptions({ includeDeleted: true })
    .lean<Array<{ _id: unknown }>>();
  return accounts.map(account => String(account._id));
}

/** The subject for `emails`; throws when any of them belongs to an account. */
export async function accountlessSubject(emails: readonly string[]): Promise<DataSubject> {
  const subject = emailOnlyDataSubject(emails);
  const accounts = await findAccountsWithEmails(emails);
  if (accounts.length > 0) {
    throw new Error(
      `An address belongs to account(s) ${accounts.join(', ')}: use that account's export or erasure instead`
    );
  }
  return subject;
}

/** What an erasure would do to each collection naming the person. */
export async function previewEmailSubjectErasure(subject: DataSubject): Promise<AdminErasureCollection[]> {
  assertErasableWithoutAccount(subject, DATA_HOLDER_REGISTRY);
  return erasureRegistry.scope(subject, async () => {});
}

/**
 * Erases every email-keyed record naming the person, then lists what still names them and records a
 * `data_subject.email_erasure.completed` audit entry with the counts. Idempotent.
 */
export async function eraseEmailSubject(
  subject: DataSubject
): Promise<{ remaining: AdminErasureCollection[]; unclassified: string[] }> {
  assertEveryModelClassified(mongoose.modelNames());
  const scope = await previewEmailSubjectErasure(subject);
  await erasureRegistry.erase(subject, async () => {});
  const { remaining, unclassified } = await erasureRegistry.audit(subject);
  const emailsHash = erasureEmailsHash(subject.emails);
  await adminAuditService.recordAdminAction(
    {
      action: 'data_subject.email_erasure.completed',
      actor: { kind: 'script', scope: 'platform', name: 'email-data-subject', wasAdmin: false },
      // The record outlives the erasure, so it names the person by a keyed hash, never an address.
      target: { kind: 'system', id: `email-subject:${emailsHash}`, displayName: 'Data subject without an account' },
      summary:
        remaining.length === 0 && unclassified.length === 0
          ? 'erased the email-keyed records of a person without an account; nothing outside the stated retentions still names them'
          : `erased the email-keyed records of a person without an account; ${remaining.length} collection(s) still ` +
            `name them and ${unclassified.length} unclassified model(s) were not checked`,
      // The hash stays in target.id: redactAuditPayload blanks any details key containing "hash".
      details: { keyId: erasureKeyId(), addressCount: subject.emails.length, scope, remaining, unclassified },
      context: { source: 'script' },
    },
    { db: { adminAuditLog: adminAuditLogRepository } }
  );
  return { remaining, unclassified };
}

export type EmailSubjectExport = {
  records: Record<string, ExportedRecord[]>;
  /** Per model, the reference paths whose query failed: the export is incomplete there. */
  failed: Record<string, string[]>;
};

/** Every stored record that names the person, by model. */
export async function exportEmailSubject(subject: DataSubject): Promise<EmailSubjectExport> {
  assertEveryModelClassified(mongoose.modelNames());
  const exporter = new SubjectRecordExport(subject);
  const result: EmailSubjectExport = { records: {}, failed: {} };
  for (const model of await exporter.walkOrder()) {
    const records: ExportedRecord[] = [];
    for await (const record of exporter.records(model)) records.push(record);
    if (records.length > 0) result.records[model] = records;
    const failed = exporter.failedReferences(model).map(failure => failure.path);
    if (failed.length > 0) result.failed[model] = failed;
  }
  return result;
}
