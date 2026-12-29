import type { AccountCampaignGroup } from './schemas/accountCampaign';

/** The accounts a detection is about: a campaign's direct members, or everyone a detector without a group names. */
export const detectionDirectAccounts = (detection: {
  userIds?: readonly string[] | null;
  group?: { members: readonly Pick<AccountCampaignGroup['members'][number], 'userId' | 'membership'>[] } | null;
}): string[] => [
  ...new Set(
    detection.group
      ? detection.group.members.filter(member => member.membership === 'direct').map(member => member.userId)
      : (detection.userIds ?? [])
  ),
];

/**
 * Whether two account groups are the same one: at least two accounts in common, and at least half of the
 * smaller group. Used when a campaign is re-observed (ShadowDetectionModel) and when detections are shown
 * as one case, so both agree on what counts as one group.
 */
export const isSameAccountGroup = (sharedCount: number, sizeA: number, sizeB: number): boolean =>
  sharedCount >= 2 && sharedCount * 2 >= Math.min(sizeA, sizeB);

/** What grouping reads of a detection. Dates may be ISO strings, since the client groups the JSON response. */
export type DetectionCaseInput = {
  id: string;
  userIds: readonly string[];
  detectedAt: Date | string;
  group: {
    members: readonly Pick<AccountCampaignGroup['members'][number], 'userId' | 'membership'>[];
    links: readonly Pick<AccountCampaignGroup['links'][number], 'userIds'>[];
  } | null;
};

export type DetectionCaseAccountLink = {
  userId: string;
  /** Detections in the case that name the account. */
  detectionCount: number;
  /** Other core accounts it is linked to by those detections. */
  linkedAccountCount: number;
};

export type DetectionCase<Detection extends DetectionCaseInput> = {
  /** The id of the detection whose accounts are the case's core. */
  id: string;
  /** The core accounts, those in the most detections first. */
  accounts: DetectionCaseAccountLink[];
  /** Accounts the case's detections name that are not core accounts. */
  otherAccounts: DetectionCaseAccountLink[];
  /** Newest first. */
  detections: Detection[];
};

type Candidate<Detection> = { detection: Detection; direct: string[]; time: number };
type OpenCase<Detection> = { core: Candidate<Detection>; coreIds: Set<string>; members: Candidate<Detection>[] };

const byId = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

const newestFirst = <Detection extends DetectionCaseInput>(
  left: Candidate<Detection>,
  right: Candidate<Detection>
): number => right.time - left.time || byId(left.detection.id, right.detection.id);

/**
 * Groups detections about the same accounts into cases. The result depends only on the detections, never on
 * their order.
 *
 * A case's core is the accounts of ONE detection, fixed when the case is opened: detections are taken largest
 * group first (then newest, then id), and one that matches no existing core opens a case. Everything else joins
 * by matching a core, so two detections that only have a third in common never merge through it. Accounts a
 * joining detection brings along are not added to the core.
 *
 * A detection about several accounts joins the core it shares the most accounts with; a detection about one
 * account joins the case whose core has it, the one with the newest detection if there are several. A detection
 * that ends up alone is not a case and is left out.
 */
export function groupDetectionCases<Detection extends DetectionCaseInput>(
  detections: readonly Detection[]
): DetectionCase<Detection>[] {
  const candidates = detections
    .map(detection => ({
      detection,
      direct: detectionDirectAccounts(detection),
      time: new Date(detection.detectedAt).getTime(),
    }))
    .sort(newestFirst);
  const groups = candidates
    .filter(candidate => candidate.direct.length > 1)
    .sort((left, right) => right.direct.length - left.direct.length || newestFirst(left, right));

  const cases: OpenCase<Detection>[] = [];
  const casesByAccount = new Map<string, OpenCase<Detection>[]>();

  const sharedCounts = (candidate: Candidate<Detection>) => {
    const shared = new Map<OpenCase<Detection>, number>();
    for (const userId of candidate.direct) {
      for (const entry of casesByAccount.get(userId) ?? []) shared.set(entry, (shared.get(entry) ?? 0) + 1);
    }
    return [...shared].filter(([entry, count]) =>
      isSameAccountGroup(count, candidate.direct.length, entry.coreIds.size)
    );
  };

  const joining: Candidate<Detection>[] = [];
  for (const candidate of groups) {
    if (sharedCounts(candidate).length > 0) {
      joining.push(candidate);
      continue;
    }
    const opened = { core: candidate, coreIds: new Set(candidate.direct), members: [candidate] };
    cases.push(opened);
    for (const userId of candidate.direct) {
      casesByAccount.set(userId, [...(casesByAccount.get(userId) ?? []), opened]);
    }
  }
  // Matched only once every core is known: a later, smaller core can be the better match.
  for (const candidate of joining) {
    const [best] = sharedCounts(candidate).sort(
      ([left, leftCount], [right, rightCount]) => rightCount - leftCount || newestFirst(left.core, right.core)
    );
    best[0].members.push(candidate);
  }

  // Measured before any single-account detection joins, so those cannot influence each other.
  for (const entry of cases) entry.members.sort(newestFirst);
  const newest = new Map(cases.map(entry => [entry, entry.members[0]]));
  for (const candidate of candidates) {
    if (candidate.direct.length !== 1) continue;
    const matches = casesByAccount.get(candidate.direct[0]) ?? [];
    const [target] = [...matches].sort((left, right) => newestFirst(newest.get(left)!, newest.get(right)!));
    target?.members.push(candidate);
  }

  return cases
    .filter(entry => entry.members.length > 1)
    .map(entry => ({ ...entry, members: entry.members.sort(newestFirst) }))
    .sort((left, right) => newestFirst(left.members[0], right.members[0]))
    .map(entry => ({
      id: entry.core.detection.id,
      ...accountLinks(entry),
      detections: entry.members.map(member => member.detection),
    }));
}

/** How each account a case names is linked to the case's core accounts. */
function accountLinks<Detection extends DetectionCaseInput>({
  coreIds,
  members,
}: OpenCase<Detection>): Pick<DetectionCase<Detection>, 'accounts' | 'otherAccounts'> {
  const counts = new Map<string, number>();
  const linked = new Map<string, Set<string>>();
  for (const { detection, direct } of members) {
    const directIds = new Set(direct);
    const directCore = direct.filter(userId => coreIds.has(userId));
    const named = new Set([...detection.userIds, ...(detection.group?.members ?? []).map(member => member.userId)]);
    for (const userId of named) {
      const isDirect = directIds.has(userId);
      // A weak mention of a core account is not a reason it is in the case.
      if (coreIds.has(userId) && !isDirect) continue;
      counts.set(userId, (counts.get(userId) ?? 0) + 1);
      const others = linked.get(userId) ?? new Set<string>();
      linked.set(userId, others);
      const reached = isDirect ? directCore : weakLinks(detection, userId, directCore);
      for (const other of reached) if (other !== userId) others.add(other);
    }
  }
  const links = [...counts]
    .map(([userId, detectionCount]) => ({
      userId,
      detectionCount,
      linkedAccountCount: linked.get(userId)?.size ?? 0,
    }))
    .sort(
      (left, right) =>
        right.detectionCount - left.detectionCount ||
        right.linkedAccountCount - left.linkedAccountCount ||
        byId(left.userId, right.userId)
    );
  return {
    accounts: links.filter(link => coreIds.has(link.userId)),
    otherAccounts: links.filter(link => !coreIds.has(link.userId)),
  };
}

/**
 * The core accounts a transitive campaign member is linked to directly. The stored link list is capped, so
 * with no link left to read it falls back to every core account the campaign has.
 */
function weakLinks(detection: DetectionCaseInput, userId: string, core: readonly string[]): readonly string[] {
  const neighbours = new Set(
    (detection.group?.links ?? []).filter(link => link.userIds.includes(userId)).flatMap(link => link.userIds)
  );
  const direct = core.filter(other => neighbours.has(other));
  return direct.length > 0 ? direct : core;
}
