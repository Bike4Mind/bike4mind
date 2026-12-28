import {
  DETECTION_CASE_USAGE_TOP_MODELS,
  emailDomainOf,
  type AccountCampaignLink,
  type DetectionCaseAccount,
  type DetectionCaseUsage,
  type DetectionCaseBriefEntry,
  type ShadowDetectionAccount,
  type ShadowDetectionBurstPeers,
  type ShadowDetectionItem,
} from '@bike4mind/common';
import {
  loadCaseBriefAccounts,
  shadowDetectionRepository,
  usageEventRepository,
  type CaseBriefAccountRow,
  type IUserSpendProfile,
} from '@bike4mind/database';
import { userService } from '@bike4mind/services';
import { accountBlockReasons } from '@bike4mind/services/userService/accountState';
import { liveDeviceLinkReaders, measureDeviceNetworkSpread } from '../autoContainment/deviceLinkEvaluation';
import {
  liveCampaignReadDeps,
  readCampaignAccounts,
  type CampaignRead,
  type CampaignReadDeps,
} from '../campaignFacts/loadCampaignFacts';
import type { CampaignAccount } from '../campaignFacts/campaignFacts';
import { accountShape, maskEmail } from './accountShape';
import {
  buildDetectionCaseBrief,
  qualifyingAccounts,
  type CaseBriefAccountInput,
  type CaseEvidenceInput,
  type CaseEvidenceOptions,
} from './caseBrief';

/**
 * The case briefs for a page of listed detections, in a fixed number of batched reads however many
 * detections are listed: one user read, one spend aggregation and one API key count over every
 * account the detections and their burst peers name, one lookup each for signup holds on their mail
 * domains and for why suspended accounts were suspended, then one baseline read for the devices any case
 * shares, which the common-device guard needs before a shared device counts as a link. With
 * `includeLargerCases`, one detection read adds the recent cases the listed accounts are also named in, and
 * the accounts and devices only those cases have go through a second batch of the same reads. Kept apart so
 * that a failure there costs the larger cases (reported as `largerCases`) and never changes the page's own.
 */

const SPEND_LOOKBACK_MS = 30 * 24 * 60 * 60_000;
const RECENT_USE_MS = 24 * 60 * 60_000;
const LARGER_CASE_LOOKBACK_MS = 30 * 24 * 60 * 60_000;
/** Newest first; a case past this is not considered, which can only withhold a conclusion. */
const LARGER_CASE_LIMIT = 500;
const COMMON_DEVICE_MIN_NETWORKS = userService.DEFAULT_DEVICE_LINK_POLICY.commonDeviceMinNetworks;

/** Evidence a brief can be built without: a failed read withholds what it proves. */
export type CaseBriefEvidenceRead = 'deviceBaseline' | 'largerCases' | CampaignRead;

type OnEvidenceReadError = (read: CaseBriefEvidenceRead, error: unknown) => void;

/** A recent detection that names several accounts, as stored: burst peers are not part of it. */
export type LargerCaseCandidate = Pick<ShadowDetectionItem, 'id' | 'userIds' | 'detectedAt'> & {
  links?: AccountCampaignLink[];
};

export type CaseBriefDeps = CampaignReadDeps & {
  findLargerCases: (userIds: string[], since: Date) => Promise<LargerCaseCandidate[]>;
  loadAccounts: (ids: string[]) => Promise<CaseBriefAccountRow[]>;
  spendByUsers: (
    ids: string[],
    since: Date,
    maxModels: number | 'all',
    until: Date
  ) => Promise<Record<string, IUserSpendProfile>>;
  /** Baseline network spread for the given shared device keys (deviceLinkEvaluation.ts). */
  deviceSpread: (devices: userService.DeviceRecord[], keys: Set<string>) => Promise<Map<string, number>>;
  now: () => Date;
};

export const liveCaseBriefDeps: CaseBriefDeps = {
  ...liveCampaignReadDeps,
  findLargerCases: (userIds, since) =>
    shadowDetectionRepository.findMultiAccountCases(userIds, { since, limit: LARGER_CASE_LIMIT }),
  loadAccounts: ids => loadCaseBriefAccounts(ids),
  spendByUsers: (ids, since, maxModels, until) =>
    usageEventRepository.spendProfileByUsers(ids, since, maxModels, until),
  deviceSpread: (devices, keys) =>
    measureDeviceNetworkSpread(devices, keys, COMMON_DEVICE_MIN_NETWORKS, liveDeviceLinkReaders),
  now: () => new Date(),
};

export type CaseBriefs = { caseAccounts: DetectionCaseAccount[]; briefs: DetectionCaseBriefEntry[] };

type AccountFacts = CaseEvidenceInput & { row: CaseBriefAccountRow | null };

type CaseMember = { account: DetectionCaseAccount; row: CaseBriefAccountRow | null };

function toAccountFacts(
  userId: string,
  row: CaseBriefAccountRow | null,
  spent: number,
  campaign: CampaignAccount | null
): AccountFacts {
  const shape = accountShape(row?.email ?? null, row?.username ?? null);
  return {
    account: {
      userId,
      signedUpAt: row?.createdAt ?? null,
      spent30d: Math.round(spent * 100) / 100,
      grantCredits: row?.grantCredits ?? null,
      shape: { ...shape, disposableDomain: shape.disposableDomain || (campaign?.throwawayDomain ?? false) },
    },
    row,
    emailDomain: row?.email ? emailDomainOf(row.email.trim().toLowerCase()) : null,
    deviceKeys: row ? userService.deviceKeysOf(row.devices) : [],
    campaign,
  };
}

function toCaseAccount(status: ShadowDetectionAccount, { account, row }: AccountFacts): DetectionCaseAccount {
  return {
    ...account,
    status: status.status,
    maskedEmail: maskEmail(row?.email ?? null),
    username: row?.username ?? null,
    balance: status.currentCredits,
    activeApiKeys: status.activeApiKeys,
  };
}

function toBriefInput(
  { row, emailDomain, deviceKeys, campaign }: AccountFacts,
  account: DetectionCaseAccount,
  role: CaseBriefAccountInput['role']
): CaseBriefAccountInput {
  return {
    account,
    role,
    displayName: row?.name ?? null,
    emailDomain,
    deviceKeys,
    signupIp: row?.signupIp ?? null,
    signupAsn: row?.signupAsn ?? null,
    hostingNetwork: row?.hostingNetwork ?? null,
    campaign,
  };
}

/** `status` covers suspension and deletion only; a dispute hold or a moderation suspension blocks the account too. */
const canUseCredits = ({ account, row }: CaseMember) =>
  account.status === 'active' && (row === null || accountBlockReasons(row).length === 0);

function caseAtRisk(members: readonly CaseMember[]): DetectionCaseUsage['atRisk'] {
  const active = members.filter(canUseCredits).map(member => member.account);
  return {
    // One unknown balance makes the total unknown: a sum without it would read as too low.
    credits: active.reduce<number | null>(
      (sum, { balance }) => (sum === null || balance === null ? null : sum + Math.max(balance, 0)),
      0
    ),
    activeAccounts: active.length,
    workingKeys: active.reduce((sum, account) => sum + account.activeApiKeys, 0),
  };
}

function caseUsage(
  members: readonly CaseMember[],
  spend: ReadonlyMap<string, IUserSpendProfile>,
  { partial, now }: { partial: boolean; now: Date }
): DetectionCaseUsage {
  const profiles = members.flatMap(({ account }) => spend.get(account.userId) ?? []);
  const recentSince = now.getTime() - RECENT_USE_MS;
  const byModel = new Map<string | null, DetectionCaseUsage['models'][number]>();
  let credits = 0;
  let firstUsageAt: Date | null = null;
  let lastUsageAt: Date | null = null;
  for (const profile of profiles) {
    credits += profile.totalCredits;
    if (!firstUsageAt || profile.firstSpendAt < firstUsageAt) firstUsageAt = profile.firstSpendAt;
    if (!lastUsageAt || profile.lastSpendAt > lastUsageAt) lastUsageAt = profile.lastSpendAt;
    for (const { model, credits: modelCredits, events } of profile.byModel) {
      const entry = byModel.get(model) ?? { model, credits: 0, events: 0 };
      entry.credits += modelCredits;
      entry.events += events;
      byModel.set(model, entry);
    }
  }
  const ranked = [...byModel.values()].sort(
    (a, b) => b.credits - a.credits || (a.model ?? '').localeCompare(b.model ?? '')
  );
  return {
    credits,
    accountsWithUsage: profiles.length,
    accountsUsed24h: profiles.filter(profile => profile.lastSpendAt.getTime() >= recentSince).length,
    firstUsageAt,
    lastUsageAt,
    atRisk: caseAtRisk(members),
    partial,
    models: ranked.slice(0, DETECTION_CASE_USAGE_TOP_MODELS),
    otherCredits: ranked.slice(DETECTION_CASE_USAGE_TOP_MODELS).reduce((sum, model) => sum + model.credits, 0),
  };
}

/** Device keys that two or more accounts of one case share: the only keys whose spread matters. */
function sharedDeviceKeys(cases: readonly (readonly CaseEvidenceInput[])[]): Set<string> {
  const shared = new Set<string>();
  for (const members of cases) {
    const seen = new Set<string>();
    for (const member of members) {
      for (const key of new Set(member.deviceKeys)) {
        if (seen.has(key)) shared.add(key);
        seen.add(key);
      }
    }
  }
  return shared;
}

/**
 * The common-device guard for these keys. A spread that cannot be read makes every device common, so
 * a failed read can only withhold a link (the brief then says needs_review), never invent one.
 */
async function commonDeviceGuard(
  facts: ReadonlyMap<string, AccountFacts>,
  keys: Set<string>,
  deps: CaseBriefDeps,
  onReadError: (error: unknown) => void
): Promise<(deviceKey: string) => boolean> {
  if (keys.size === 0) return () => true;
  const devices = [...facts.values()].flatMap(fact => fact.row?.devices ?? []);
  try {
    const spread = await deps.deviceSpread(devices, keys);
    return key => (spread.get(key) ?? 0) >= COMMON_DEVICE_MIN_NETWORKS;
  } catch (error) {
    onReadError(error);
    return () => true;
  }
}

type LargerCase = { id: string; accounts: number; detectedAt: Date; qualified: ReadonlySet<string> };

/** Most accounts first, then newest, then id: the case a smaller detection is said to be part of. */
const byCaseSize = (left: LargerCase, right: LargerCase) =>
  right.accounts - left.accounts ||
  right.detectedAt.getTime() - left.detectedAt.getTime() ||
  left.id.localeCompare(right.id);

/**
 * The candidates that meet a route on their own evidence, with the accounts that qualified there. Each is
 * judged by qualifyingAccounts, which knows nothing of larger cases, so one never leans on another.
 */
function largerCases(
  candidates: readonly LargerCaseCandidate[],
  facts: ReadonlyMap<string, AccountFacts>,
  isCommonDevice: CaseEvidenceOptions['isCommonDevice']
): LargerCase[] {
  return candidates
    .map(({ id, userIds, detectedAt, links }) => {
      const ids = [...new Set(userIds)];
      const members = ids.flatMap(userId => facts.get(userId) ?? []);
      const qualified = qualifyingAccounts(members, { isCommonDevice, links });
      return { id, accounts: ids.length, detectedAt, qualified };
    })
    .filter(({ qualified }) => qualified.size > 0)
    .sort(byCaseSize);
}

type AccountReads = { facts: ReadonlyMap<string, AccountFacts>; spend: ReadonlyMap<string, IUserSpendProfile> };

async function readAccountFacts(
  userIds: string[],
  query: {
    since: Date;
    until: Date;
    maxModels: number | 'all';
    onReadError: (read: CampaignRead, error: unknown) => void;
  },
  deps: CaseBriefDeps
): Promise<AccountReads> {
  if (userIds.length === 0) return { facts: new Map(), spend: new Map() };
  const [rows, spendById] = await Promise.all([
    deps.loadAccounts(userIds),
    deps.spendByUsers(userIds, query.since, query.maxModels, query.until),
  ]);
  const { accounts: campaign } = await readCampaignAccounts(rows, { onReadError: query.onReadError }, deps);
  const rowById = new Map(rows.map(row => [row.userId, row]));
  const spend = new Map(Object.entries(spendById));
  const facts = new Map(
    userIds.map(userId => [
      userId,
      toAccountFacts(
        userId,
        rowById.get(userId) ?? null,
        spend.get(userId)?.totalCredits ?? 0,
        campaign.get(userId) ?? null
      ),
    ])
  );
  return { facts, spend };
}

export async function loadCaseBriefs(
  input: {
    items: readonly ShadowDetectionItem[];
    burstPeers: readonly ShadowDetectionBurstPeers[];
    /** From shadowDetectionRepository.listContext: every account the items and peers name, with its API key count. */
    accounts: readonly ShadowDetectionAccount[];
    includeUsage?: boolean;
    /** Whether a detection whose accounts all qualified in another recent case reads likely_abuse too. */
    includeLargerCases?: boolean;
    /** Called for each evidence read that fails; the briefs are still built, without what it would prove. */
    onEvidenceReadError: OnEvidenceReadError;
  },
  deps: CaseBriefDeps = liveCaseBriefDeps
): Promise<CaseBriefs> {
  const now = deps.now();
  const since = new Date(now.getTime() - SPEND_LOOKBACK_MS);
  const reportLargerCases = (error: unknown) => input.onEvidenceReadError('largerCases', error);
  const listedIds = [...new Set(input.accounts.map(account => account.userId))];
  const namedOnPage = [...new Set(input.items.flatMap(item => item.userIds))];
  const readCandidates = async () => {
    const found = await deps.findLargerCases(namedOnPage, new Date(now.getTime() - LARGER_CASE_LOOKBACK_MS));
    const listed = new Set(listedIds);
    const otherIds = [...new Set(found.flatMap(({ userIds }) => userIds))].filter(id => !listed.has(id));
    const { facts } = await readAccountFacts(
      otherIds,
      { since, until: now, maxModels: 1, onReadError: (_read, error) => reportLargerCases(error) },
      deps
    );
    return { candidates: found, otherFacts: facts };
  };
  const noCandidates: Awaited<ReturnType<typeof readCandidates>> = { candidates: [], otherFacts: new Map() };
  const [{ facts, spend }, { candidates, otherFacts }] = await Promise.all([
    readAccountFacts(
      listedIds,
      { since, until: now, maxModels: input.includeUsage ? 'all' : 1, onReadError: input.onEvidenceReadError },
      deps
    ),
    input.includeLargerCases && namedOnPage.length > 0
      ? readCandidates().catch((error: unknown) => {
          reportLargerCases(error);
          return noCandidates;
        })
      : noCandidates,
  ]);
  const caseAccounts = new Map(
    input.accounts.map(status => [status.userId, toCaseAccount(status, facts.get(status.userId)!)])
  );
  const briefInputs = (userIds: ReadonlySet<string>, role: CaseBriefAccountInput['role']) =>
    [...userIds].flatMap(userId => {
      const account = caseAccounts.get(userId);
      return account ? [toBriefInput(facts.get(userId)!, account, role)] : [];
    });
  const peersOf = new Map(input.burstPeers.map(peers => [peers.detectionId, peers]));
  const cases = input.items.map(item => {
    const burstPeers = peersOf.get(item.id);
    const namedIds = new Set(item.userIds);
    const peerIds = new Set((burstPeers?.userIds ?? []).filter(id => !namedIds.has(id)));
    const members = [...briefInputs(namedIds, 'named'), ...briefInputs(peerIds, 'peer')];
    const group = item.group;
    const campaignMembersOmitted =
      group?.truncated === true && group.members.length < group.totals.direct + group.totals.transitive;
    const partial =
      campaignMembersOmitted || Boolean(burstPeers?.truncated) || members.length < namedIds.size + peerIds.size;
    return { detectionId: item.id, namedIds, members, links: group?.links, partial };
  });
  const pageKeys = sharedDeviceKeys(cases.map(entry => entry.members));
  const candidateFacts = new Map([...facts, ...otherFacts]);
  const candidateKeys = sharedDeviceKeys(
    candidates.map(({ userIds }) => [...new Set(userIds)].flatMap(id => candidateFacts.get(id) ?? []))
  );
  const [isCommonDevice, isCommonCandidateDevice] = await Promise.all([
    commonDeviceGuard(facts, pageKeys, deps, error => input.onEvidenceReadError('deviceBaseline', error)),
    commonDeviceGuard(
      candidateFacts,
      new Set([...candidateKeys].filter(key => !pageKeys.has(key))),
      deps,
      reportLargerCases
    ),
  ]);
  const larger = largerCases(candidates, candidateFacts, key =>
    pageKeys.has(key) ? isCommonDevice(key) : isCommonCandidateDevice(key)
  );
  const briefs = cases.map(({ detectionId, namedIds, members, links, partial }) => {
    const largerCase =
      namedIds.size > 0
        ? larger.find(({ id, qualified }) => id !== detectionId && [...namedIds].every(named => qualified.has(named)))
        : undefined;
    const brief = buildDetectionCaseBrief(members, { isCommonDevice, links, largerCase });
    if (!input.includeUsage) return { detectionId, brief };
    const usage = caseUsage(
      members.map(({ account }) => ({ account, row: facts.get(account.userId)?.row ?? null })),
      spend,
      { partial, now }
    );
    return { detectionId, brief: { ...brief, usage } };
  });
  return { caseAccounts: [...caseAccounts.values()], briefs };
}
