import { FeedbackModel, FeedbackRoutingRuleModel, FeedbackRoutingTeamModel, assignFeedback } from '@bike4mind/database';
import { FeedbackStatus } from '@bike4mind/common';
import { type MigrationFile } from './index';

const BACKFILL_DAYS = 30;

/**
 * Builds the owner-routing indexes, then gives every New report from the last 30 days an owner.
 *
 * Silent on purpose: no email or Slack, so a deploy does not send a burst of pings. Writes no
 * history entry either; the owner shows on the report. With no triage team set up yet, nothing
 * can be assigned and this logs and moves on; the escalation sweep assigns those reports later.
 */
const migration: MigrationFile = {
  id: 20261210114541,
  name: 'feedback-owner-routing',
  // Required: why up() is safe to run again after it failed partway. See ../README.md.
  rerunSafe:
    'createIndexes is a no-op for existing indexes, and assignFeedback only writes reports that are still New and unowned.',

  up: async () => {
    await Promise.all([
      FeedbackModel.createIndexes(),
      FeedbackRoutingTeamModel.createIndexes(),
      FeedbackRoutingRuleModel.createIndexes(),
    ]);

    if (!(await FeedbackRoutingTeamModel.exists({ isTriage: true }))) {
      console.log('No triage team yet; skipping the owner backfill.');
      return;
    }
    const since = new Date(Date.now() - BACKFILL_DAYS * 24 * 60 * 60 * 1000);
    const reports = await FeedbackModel.find({
      status: FeedbackStatus.New,
      assigneeId: { $exists: false },
      createdAt: { $gte: since },
    })
      .select('_id')
      .lean();
    let assigned = 0;
    let failed = 0;
    // One bad report must not stop the migration chain; the escalation sweep retries it later.
    for (const report of reports) {
      try {
        if (await assignFeedback(String(report._id))) assigned++;
      } catch (err) {
        failed++;
        console.error(`Could not assign report ${String(report._id)}:`, err);
      }
    }
    console.log(`Assigned ${assigned} of ${reports.length} New reports (${failed} failed).`);
  },

  down: async () => {
    // Owners are additive. Unassigning, if ever wanted, is a deliberate forward migration.
  },
};

export default migration;
