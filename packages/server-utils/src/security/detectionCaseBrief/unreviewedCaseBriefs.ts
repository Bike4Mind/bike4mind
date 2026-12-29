import {
  isPartOfLargerCase,
  SHADOW_DETECTION_LIST_LIMIT,
  type DetectionCaseAccount,
  type DetectionCaseBrief,
  type ShadowDetectionItem,
} from '@bike4mind/common';
import { shadowDetectionRepository } from '@bike4mind/database';
import { loadCaseBriefs, type CaseBriefEvidenceRead, type CaseBriefs } from './loadCaseBriefs';

/**
 * The case briefs of ungraded detections, for the readers that only need the conclusions: the
 * Detections sidebar badge (packages/server-utils/src/admin/actionCounts.ts) and the daily clear-case
 * digest (apps/workers/src/cron/detectionClearCaseDigest.ts). Both read the same window the Detections
 * page lists (SHADOW_DETECTION_LIST_LIMIT, newest first), so a badge never counts a case the page hides.
 */

export type UnreviewedCase = { item: ShadowDetectionItem; brief: DetectionCaseBrief };

export type UnreviewedCaseBriefs = {
  cases: UnreviewedCase[];
  /** Every account the cases name, keyed by user id, with its email already masked. */
  accounts: ReadonlyMap<string, DetectionCaseAccount>;
  /** True when more ungraded detections matched than the window holds. */
  truncated: boolean;
  /**
   * True when the device baseline, signup holds or suspension reasons could not be read. Briefs then
   * miss what that read proves, so a likely_abuse case can read as needs_review: a reader must treat
   * the conclusions as unknown, not as "nothing found".
   */
  evidenceReadFailed: boolean;
  /**
   * True when larger cases were asked for and could not be read in full. No case to review is missed, since
   * isCaseToReview leaves those out, but one counted as needs_review may be part of a larger case.
   */
  largerCasesReadFailed: boolean;
};

export type UnreviewedCaseBriefsDeps = {
  listUnreviewedSince: (since: Date, limit: number, until?: Date) => Promise<ShadowDetectionItem[]>;
  listContext: (items: ShadowDetectionItem[]) => ReturnType<typeof shadowDetectionRepository.listContext>;
  loadBriefs: (input: Parameters<typeof loadCaseBriefs>[0]) => Promise<CaseBriefs>;
};

export const liveUnreviewedCaseBriefsDeps: UnreviewedCaseBriefsDeps = {
  listUnreviewedSince: (since, limit, until) => shadowDetectionRepository.listUnreviewedSince(since, limit, { until }),
  listContext: items => shadowDetectionRepository.listContext(items),
  loadBriefs: input => loadCaseBriefs(input),
};

const EVERY_DETECTION = new Date(0);

export async function loadUnreviewedCaseBriefs(
  input: {
    /** Only detections recorded at or after this; omit for every ungraded detection. */
    since?: Date;
    /** Only detections recorded before this; omit for no upper bound. */
    until?: Date;
    /** Passed to loadCaseBriefs; a reader that only counts isCaseToReview does not need it. */
    includeLargerCases?: boolean;
    onEvidenceReadError: (read: CaseBriefEvidenceRead, error: unknown) => void;
  },
  deps: UnreviewedCaseBriefsDeps = liveUnreviewedCaseBriefsDeps
): Promise<UnreviewedCaseBriefs> {
  const listed = await deps.listUnreviewedSince(
    input.since ?? EVERY_DETECTION,
    SHADOW_DETECTION_LIST_LIMIT + 1,
    input.until
  );
  const items = listed.slice(0, SHADOW_DETECTION_LIST_LIMIT);
  if (items.length === 0) {
    return {
      cases: [],
      accounts: new Map(),
      truncated: false,
      evidenceReadFailed: false,
      largerCasesReadFailed: false,
    };
  }

  const { accounts, burstPeers } = await deps.listContext(items);
  let evidenceReadFailed = false;
  let largerCasesReadFailed = false;
  const { caseAccounts, briefs } = await deps.loadBriefs({
    items,
    burstPeers,
    accounts,
    includeLargerCases: input.includeLargerCases,
    onEvidenceReadError: (read, error) => {
      if (read === 'largerCases') largerCasesReadFailed = true;
      else evidenceReadFailed = true;
      input.onEvidenceReadError(read, error);
    },
  });
  const briefById = new Map(briefs.map(entry => [entry.detectionId, entry.brief]));
  const cases = items.flatMap(item => {
    const brief = briefById.get(item.id);
    return brief ? [{ item, brief }] : [];
  });
  return {
    cases,
    accounts: new Map(caseAccounts.map(account => [account.userId, account])),
    truncated: listed.length > SHADOW_DETECTION_LIST_LIMIT,
    evidenceReadFailed,
    largerCasesReadFailed,
  };
}

/**
 * A likely_abuse case the badge and the digest count: one with evidence of its own. A detection that is only
 * part of a larger case is left out, so one campaign is not counted once per account.
 */
export const isCaseToReview = ({ brief }: UnreviewedCase): boolean =>
  brief.conclusion === 'likely_abuse' && !isPartOfLargerCase(brief);
