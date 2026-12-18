import { ActivityInsightsReport, User, mongoose } from '@bike4mind/database';
import { PlatformCompletionAccountingError } from '@bike4mind/services';

export const ACTIVITY_REPORT_MAX_ADMISSIONS = 64;
export const activityReportActiveSubjectFilter = {
  'deletion.purgeStartedAt': null,
  'accountFilePurge.startedAt': null,
} as const;

function users() {
  const database = mongoose.connection.db;
  if (!database) throw new Error('Activity report admission requires a database');
  return database.collection<{
    _id: mongoose.Types.ObjectId;
    activityInsightsReportAdmissions?: string[];
    deletion?: { purgeStartedAt?: Date };
    accountFilePurge?: { startedAt?: Date };
  }>(User.collection.name);
}

export async function admitActivityReportSubjects(reportId: string, subjectIds: readonly string[]): Promise<void> {
  for (const subjectId of subjectIds) {
    const _id = new mongoose.Types.ObjectId(subjectId);
    const user = await users().findOne({ _id }, { projection: { activityInsightsReportAdmissions: 1 } });
    const admissions = (user?.activityInsightsReportAdmissions ?? []) as string[];
    if (!Array.isArray(admissions) || admissions.length > ACTIVITY_REPORT_MAX_ADMISSIONS)
      throw new PlatformCompletionAccountingError('invalid_report_admissions');
    if (admissions.length) {
      const existing = await ActivityInsightsReport.collection
        .find({ _id: { $in: admissions.map(id => new mongoose.Types.ObjectId(id)) } }, { projection: { _id: 1 } })
        .toArray();
      const present = new Set(existing.map(record => String(record._id)));
      const absent = admissions.filter(id => !present.has(id));
      if (absent.length)
        // update-validators-off: Native-driver cleanup cannot use Mongoose validator options.
        await users().updateOne(
          { _id, ...activityReportActiveSubjectFilter },
          { $pull: { activityInsightsReportAdmissions: { $in: absent } } }
        );
    }
    // update-validators-off: Native-driver admission is validated by its atomic capacity and purge-marker filter.
    const admitted = await users().updateOne(
      {
        _id,
        ...activityReportActiveSubjectFilter,
        $or: [
          { activityInsightsReportAdmissions: reportId },
          { [`activityInsightsReportAdmissions.${ACTIVITY_REPORT_MAX_ADMISSIONS - 1}`]: { $exists: false } },
        ],
      },
      { $addToSet: { activityInsightsReportAdmissions: reportId } }
    );
    if (admitted.matchedCount !== 1) throw new PlatformCompletionAccountingError('report_subject_unavailable');
  }
}

export async function releaseActivityReportSubjects(reportId: string, subjectIds: readonly string[]): Promise<void> {
  if (!subjectIds.length) return;
  // update-validators-off: Native-driver release only removes an acknowledged artifact admission.
  await users().updateMany(
    { _id: { $in: subjectIds.map(id => new mongoose.Types.ObjectId(id)) }, ...activityReportActiveSubjectFilter },
    { $pull: { activityInsightsReportAdmissions: reportId } }
  );
}

export async function purgeActivityReportAdmissions(userId: string): Promise<void> {
  const user = await users().findOne(
    { _id: new mongoose.Types.ObjectId(userId) },
    {
      projection: {
        activityInsightsReportAdmissions: 1,
        'deletion.purgeStartedAt': 1,
        'accountFilePurge.startedAt': 1,
      },
    }
  );
  if (!user) return;
  const admissions = (user.activityInsightsReportAdmissions ?? []) as string[];
  if (!Array.isArray(admissions) || admissions.length > ACTIVITY_REPORT_MAX_ADMISSIONS)
    throw new Error('Invalid activity report admissions');
  if (!admissions.length) return;
  if (!user.deletion?.purgeStartedAt && !user.accountFilePurge?.startedAt)
    throw new Error('Activity report erasure requires irreversible purge marker');
  await ActivityInsightsReport.collection.deleteMany({
    _id: { $in: admissions.map(id => new mongoose.Types.ObjectId(id)) },
  });
}
