import type { AdminErasureCollection } from '@bike4mind/common';
import { User, mongoose } from '@bike4mind/database';
import { escapeRegex } from '@bike4mind/utils/escapeRegex';
import { emailOnlyDataSubject, normaliseEmail, type DataSubject } from './dataSubject';
import { erasureRegistry } from './erasureRegistry';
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
  // `email` is stored as written, in any case: a missed account would let its records be erased
  // without it, so this one-off lookup matches case-insensitively (an index scan, not a seek).
  // `previousEmails` is stored normalised.
  const current = normalised.map(email => new RegExp(`^\\s*${escapeRegex(email)}\\s*$`, 'i'));
  const accounts = await User.find(
    { $or: [{ email: { $in: current } }, { previousEmails: { $in: normalised } }] },
    { _id: 1 }
  )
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
export function previewEmailSubjectErasure(subject: DataSubject): Promise<AdminErasureCollection[]> {
  return erasureRegistry.scope(subject, async () => {});
}

/** Erases every email-keyed record naming the person, then lists what still names them. Idempotent. */
export async function eraseEmailSubject(
  subject: DataSubject
): Promise<{ remaining: AdminErasureCollection[]; unclassified: string[] }> {
  assertEveryModelClassified(mongoose.modelNames());
  await erasureRegistry.erase(subject, async () => {});
  return erasureRegistry.audit(subject);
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
