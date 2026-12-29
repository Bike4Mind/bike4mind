import {
  type AbuseAssessmentResult,
  type ShadowDetectionItem,
  type ShadowDetectionVerdict,
  type ShadowDetector,
} from '@bike4mind/common';
import {
  abuseAssessmentRepository,
  AdminAuditLogModel,
  shadowDetectionRepository,
  usageEventRepository,
  User,
} from '@bike4mind/database';
import { userService } from '@bike4mind/services';
import type { Logger } from '@bike4mind/observability';
import type { AdminAuditWriter } from '@bike4mind/server-utils/utils/adminAudit';
import { ACCOUNT_STATUS_ACTIONS_FILTER } from '@bike4mind/server-utils/security/accountStatusAuditActions';
import { loadFastKeyCorroboration } from './fastKeyCorroboration';

/**
 * Grades stale, ungraded signup network burst and fast-key farming detections insufficient_evidence as
 * automation, unless a named account was suspended or reinstated, another detector names it, or the
 * latest assessment says abuse, or says legitimate automation when a named account has spent credits. A
 * fast-key detection also stays ungraded while the account is corroborated now
 * (evaluateFastKeyCorroboration). A person grading in between wins. The rule is also stated in
 * shadowDetectionExplainer.tsx and the description of shadowDetectionAutoGradeAfterDays
 * (common/src/schemas/settings.ts); keep them in sync.
 */

export const AUTO_GRADED_DETECTORS = ['signupNetworkBurst', 'fastKeyFarming'] as const satisfies ShadowDetector[];
export type AutoGradedDetector = (typeof AUTO_GRADED_DETECTORS)[number];
const AUTO_GRADE_VERDICT: ShadowDetectionVerdict = 'insufficient_evidence';
/** Detections read per page. */
export const AUTO_GRADE_BATCH_LIMIT = 500;
/**
 * Detections considered per run. Skipped records stay ungraded, so a run pages past them instead of
 * re-reading the same oldest page; the hourly run drains a larger backlog over several runs.
 */
export const AUTO_GRADE_SCAN_LIMIT = 5_000;
/** Detections graded per run; each grade is two sequential writes inside the campaign sweep's Lambda. */
export const AUTO_GRADE_GRADE_LIMIT = 500;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_TIME_MS = 20_000;
const OBJECT_ID = /^[0-9a-f]{24}$/i;

export type StaleDetectionGradeDeps = {
  /** Ungraded detections before `before`, oldest first by (detectedAt, id), starting after `after`. */
  listStale: (before: Date, limit: number, after?: { detectedAt: Date; id: string }) => Promise<ShadowDetectionItem[]>;
  /** Of these users, those banned now; containing an account also sets isBanned (admin/usersBulk/execute.ts). */
  suspendedUserIds: (userIds: string[]) => Promise<Set<string>>;
  /** Each user's latest suspend or reinstate at or after `since`; users with none are absent. */
  latestStatusChanges: (userIds: string[], since: Date) => Promise<Map<string, Date>>;
  /** Of these users, those another detector has flagged. */
  flaggedByOtherDetectors: (userIds: string[]) => Promise<Set<string>>;
  /** The latest judged (not unknown) assessment result per detection id; unassessed ids are absent. */
  latestAssessments: (detectionIds: string[]) => Promise<Map<string, AbuseAssessmentResult>>;
  /** Of these users, those that ever spent credits. */
  usersWithSpend: (userIds: string[]) => Promise<Set<string>>;
  /**
   * Judges the detection again on current facts. Absent for a detector whose evidence does not change.
   * `evidence` completes the verdict reason.
   */
  recheck?: (detection: ShadowDetectionItem) => Promise<{ corroborated: boolean; evidence: string }>;
  grade: (input: {
    id: string;
    expectedRevision: number;
    verdict: ShadowDetectionVerdict;
    reason: string;
  }) => Promise<ShadowDetectionItem | null>;
  writeAudit: AdminAuditWriter;
  logger: Pick<Logger, 'error'>;
};

export type StaleDetectionGradeReport = {
  considered: number;
  graded: number;
  skipped: {
    accountActioned: number;
    otherDetector: number;
    assessment: number;
    spend: number;
    corroborated: number;
    changedMeanwhile: number;
  };
  failed: number;
  /** True when the run stopped at the scan limit with more ungraded detections possibly left. */
  scanLimitReached: boolean;
  /** True when the run stopped at the grade limit with more ungraded detections possibly left. */
  gradeLimitReached: boolean;
  /** True when `shouldStop` ended the run with more ungraded detections possibly left. */
  stopped: boolean;
};

export const autoGradeReason = (afterDays: number) =>
  `No suspension, reinstatement or other detector within ${afterDays} days, and no abuse in the latest assessment`;

type SkipReason = Exclude<keyof StaleDetectionGradeReport['skipped'], 'corroborated' | 'changedMeanwhile'>;

function skipReason(
  detection: ShadowDetectionItem,
  facts: {
    suspended: Set<string>;
    statusChanges: Map<string, Date>;
    flagged: Set<string>;
    assessments: Map<string, AbuseAssessmentResult>;
    spenders: Set<string>;
  }
): SkipReason | null {
  const actioned = detection.userIds.some(userId => {
    const changedAt = facts.statusChanges.get(userId);
    return facts.suspended.has(userId) || (changedAt !== undefined && changedAt >= detection.detectedAt);
  });
  if (actioned) return 'accountActioned';
  if (detection.userIds.some(userId => facts.flagged.has(userId))) return 'otherDetector';
  const assessment = facts.assessments.get(detection.id);
  if (assessment === undefined || assessment === 'insufficient_evidence') return null;
  if (assessment === 'legitimate_automation') {
    return detection.userIds.some(userId => facts.spenders.has(userId)) ? 'spend' : null;
  }
  // Abuse, and any result added later, stays with a person.
  return 'assessment';
}

export async function gradeStaleDetections({
  afterDays,
  now,
  deps,
  limit = AUTO_GRADE_BATCH_LIMIT,
  scanLimit = AUTO_GRADE_SCAN_LIMIT,
  gradeLimit = AUTO_GRADE_GRADE_LIMIT,
  shouldStop = () => false,
}: {
  afterDays: number;
  now: Date;
  deps: StaleDetectionGradeDeps;
  limit?: number;
  scanLimit?: number;
  gradeLimit?: number;
  /** Read before each detection; a true result ends the run, leaving the rest for a later one. */
  shouldStop?: () => boolean;
}): Promise<StaleDetectionGradeReport> {
  const report: StaleDetectionGradeReport = {
    considered: 0,
    graded: 0,
    skipped: { accountActioned: 0, otherDetector: 0, assessment: 0, spend: 0, corroborated: 0, changedMeanwhile: 0 },
    failed: 0,
    scanLimitReached: false,
    gradeLimitReached: false,
    stopped: false,
  };
  if (!Number.isInteger(afterDays) || afterDays <= 0) return report;

  const before = new Date(now.getTime() - afterDays * DAY_MS);
  const reason = autoGradeReason(afterDays);
  let after: { detectedAt: Date; id: string } | undefined;
  while (report.considered < scanLimit) {
    const page = await deps.listStale(before, Math.min(limit, scanLimit - report.considered), after);
    if (page.length === 0) return report;
    report.considered += page.length;
    const last = page[page.length - 1];
    after = { detectedAt: last.detectedAt, id: last.id };
    await gradePage(page, reason, deps, report, gradeLimit, shouldStop);
    if (report.stopped) return report;
    if (report.graded >= gradeLimit) {
      report.gradeLimitReached = true;
      return report;
    }
  }
  report.scanLimitReached = true;
  return report;
}

async function gradePage(
  stale: ShadowDetectionItem[],
  reason: string,
  deps: StaleDetectionGradeDeps,
  report: StaleDetectionGradeReport,
  gradeLimit: number,
  shouldStop: () => boolean
): Promise<void> {
  const userIds = [...new Set(stale.flatMap(detection => detection.userIds))];
  const earliest = new Date(Math.min(...stale.map(detection => detection.detectedAt.getTime())));
  const [suspended, statusChanges, flagged, assessments] = await Promise.all([
    deps.suspendedUserIds(userIds),
    deps.latestStatusChanges(userIds, earliest),
    deps.flaggedByOtherDetectors(userIds),
    deps.latestAssessments(stale.map(detection => detection.id)),
  ]);

  const assessedLegitimate = stale.filter(detection => assessments.get(detection.id) === 'legitimate_automation');
  const spenders =
    assessedLegitimate.length > 0
      ? await deps.usersWithSpend([...new Set(assessedLegitimate.flatMap(detection => detection.userIds))])
      : new Set<string>();

  for (const detection of stale) {
    if (report.graded >= gradeLimit) return;
    if (shouldStop()) {
      report.stopped = true;
      return;
    }
    const skip = skipReason(detection, { suspended, statusChanges, flagged, assessments, spenders });
    if (skip) {
      report.skipped[skip] += 1;
      continue;
    }
    let graded: ShadowDetectionItem | null;
    let detectionReason = reason;
    try {
      const current = await deps.recheck?.(detection);
      if (current?.corroborated) {
        report.skipped.corroborated += 1;
        continue;
      }
      if (current) detectionReason = `${reason}. ${current.evidence}`;
      graded = await deps.grade({
        id: detection.id,
        expectedRevision: detection.revision,
        verdict: AUTO_GRADE_VERDICT,
        reason: detectionReason,
      });
    } catch (error) {
      report.failed += 1;
      deps.logger.error(`Auto-grading shadow detection ${detection.id} failed`, error);
      continue;
    }
    if (!graded) {
      report.skipped.changedMeanwhile += 1;
      continue;
    }
    report.graded += 1;
    try {
      await deps.writeAudit({
        action: 'security.detection.reviewed',
        target: { kind: 'system', id: graded.id, displayName: `Shadow detection ${graded.id}` },
        summary: `graded a stale ${graded.detector} detection as ${AUTO_GRADE_VERDICT} by automation`,
        reason: detectionReason,
        details: {
          detectionId: graded.id,
          detector: graded.detector,
          policyVersion: graded.policyVersion,
          wouldAction: graded.wouldAction,
          verdict: graded.verdict,
          userIds: graded.userIds,
          source: 'automation',
        },
      });
    } catch (error) {
      deps.logger.error(`Audit entry failed for shadow detection verdict ${graded.id}`, error);
    }
  }
}

const validObjectIds = (userIds: string[]) => userIds.filter(id => OBJECT_ID.test(id));

async function recheckFastKey(detection: ShadowDetectionItem): Promise<{ corroborated: boolean; evidence: string }> {
  const now = new Date();
  const [userId] = detection.userIds;
  const facts = userId ? await loadFastKeyCorroboration(userId, now) : null;
  if (!facts) return { corroborated: false, evidence: 'The account no longer exists' };
  const { corroborated, explanation, nonApiUsageEvents } = userService.evaluateFastKeyCorroboration(facts, now);
  return { corroborated, evidence: `${explanation}. Usage events outside the API now: ${nonApiUsageEvents}` };
}

/** Deps reading the live collections for one detector; the audit writer and logger come from the caller. */
export const liveStaleDetectionGradeDeps = (
  detector: AutoGradedDetector,
  deps: Pick<StaleDetectionGradeDeps, 'writeAudit' | 'logger'>
): StaleDetectionGradeDeps => ({
  ...deps,
  listStale: (before, limit, after) => shadowDetectionRepository.listUngradedBefore({ detector, before, limit, after }),
  suspendedUserIds: async userIds => {
    const ids = validObjectIds(userIds);
    if (ids.length === 0) return new Set();
    const rows = await User.find({ _id: { $in: ids }, isBanned: true }, { _id: 1 })
      .maxTimeMS(MAX_TIME_MS)
      .lean<{ _id: { toString(): string } }[]>()
      .exec();
    return new Set(rows.map(row => row._id.toString()));
  },
  latestStatusChanges: async (userIds, since) => {
    const latest = new Map<string, Date>();
    if (userIds.length === 0) return latest;
    const rows = await AdminAuditLogModel.find(
      {
        'target.kind': 'user',
        'target.id': { $in: userIds },
        occurredAt: { $gte: since },
        ...ACCOUNT_STATUS_ACTIONS_FILTER,
      },
      { 'target.id': 1, occurredAt: 1 }
    )
      .maxTimeMS(MAX_TIME_MS)
      .lean<{ target: { id: string }; occurredAt: Date }[]>()
      .exec();
    for (const { target, occurredAt } of rows) {
      const previous = latest.get(target.id);
      if (!previous || occurredAt > previous) latest.set(target.id, occurredAt);
    }
    return latest;
  },
  flaggedByOtherDetectors: userIds => shadowDetectionRepository.findUsersFlaggedByOtherDetectors(userIds, detector),
  latestAssessments: async detectionIds =>
    new Map(
      (await abuseAssessmentRepository.findLatestJudgedForDetections(detectionIds)).map(row => [
        row.detectionId,
        row.result,
      ])
    ),
  usersWithSpend: async userIds => {
    const spent = await usageEventRepository.creditsSpentByUsers(userIds);
    return new Set(userIds.filter(id => spent[id] > 0));
  },
  ...(detector === 'fastKeyFarming' && { recheck: recheckFastKey }),
  grade: input => shadowDetectionRepository.addAutomationVerdict(input),
});
