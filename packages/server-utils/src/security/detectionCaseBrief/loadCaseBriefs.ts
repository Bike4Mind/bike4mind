import {
  DETECTION_CASE_USAGE_TOP_MODELS,
  emailDomainOf,
  type DetectionCaseAccount,
  type DetectionCaseUsage,
  type DetectionCaseBriefEntry,
  type ShadowDetectionAccount,
  type ShadowDetectionBurstPeers,
  type ShadowDetectionItem,
} from '@bike4mind/common';
import {
  loadCaseBriefAccounts,
  usageEventRepository,
  type CaseBriefAccountRow,
  type IUserSpendProfile,
} from '@bike4mind/database';
import { userService } from '@bike4mind/services';
import { liveDeviceLinkReaders, measureDeviceNetworkSpread } from '../autoContainment/deviceLinkEvaluation';
import {
  liveCampaignReadDeps,
  readCampaignAccounts,
  type CampaignRead,
  type CampaignReadDeps,
} from '../campaignFacts/loadCampaignFacts';
import type { CampaignAccount } from '../campaignFacts/campaignFacts';
import { accountShape, maskEmail } from './accountShape';
import { buildDetectionCaseBrief, type CaseBriefAccountInput } from './caseBrief';

/**
 * The case briefs for a page of listed detections, in a fixed number of batched reads however many
 * detections are listed: one user read, one spend aggregation and one API key count over every
 * account the detections and their burst peers name, one lookup each for signup holds on their mail
 * domains and for why suspended accounts were suspended, then one baseline read for the devices any case
 * shares, which the common-device guard needs before a shared device counts as a link.
 */

const SPEND_LOOKBACK_MS = 30 * 24 * 60 * 60_000;
// Per account; models past this fold into the case's otherCredits.
const SPEND_MODELS_PER_ACCOUNT = 10;
const COMMON_DEVICE_MIN_NETWORKS = userService.DEFAULT_DEVICE_LINK_POLICY.commonDeviceMinNetworks;

/** Evidence a brief can be built without: a failed read withholds what it proves. */
export type CaseBriefEvidenceRead = 'deviceBaseline' | CampaignRead;

type OnEvidenceReadError = (read: CaseBriefEvidenceRead, error: unknown) => void;

export type CaseBriefDeps = CampaignReadDeps & {
  loadAccounts: (ids: string[]) => Promise<CaseBriefAccountRow[]>;
  spendByUsers: (ids: string[], since: Date) => Promise<Record<string, IUserSpendProfile>>;
  /** Baseline network spread for the given shared device keys (deviceLinkEvaluation.ts). */
  deviceSpread: (devices: userService.DeviceRecord[], keys: Set<string>) => Promise<Map<string, number>>;
  now: () => Date;
};

export const liveCaseBriefDeps: CaseBriefDeps = {
  ...liveCampaignReadDeps,
  loadAccounts: ids => loadCaseBriefAccounts(ids),
  spendByUsers: (ids, since) => usageEventRepository.spendProfileByUsers(ids, since, SPEND_MODELS_PER_ACCOUNT),
  deviceSpread: (devices, keys) =>
    measureDeviceNetworkSpread(devices, keys, COMMON_DEVICE_MIN_NETWORKS, liveDeviceLinkReaders),
  now: () => new Date(),
};

export type CaseBriefs = { caseAccounts: DetectionCaseAccount[]; briefs: DetectionCaseBriefEntry[] };

type AccountFacts = {
  account: DetectionCaseAccount;
  row: CaseBriefAccountRow | null;
  campaign: CampaignAccount | null;
};

function toCaseAccount(
  status: ShadowDetectionAccount,
  row: CaseBriefAccountRow | undefined,
  spent: number,
  throwawayDomain: boolean
): DetectionCaseAccount {
  const shape = accountShape(row?.email ?? null, row?.username ?? null);
  return {
    userId: status.userId,
    status: status.status,
    maskedEmail: maskEmail(row?.email ?? null),
    username: row?.username ?? null,
    signedUpAt: row?.createdAt ?? null,
    spent30d: Math.round(spent * 100) / 100,
    grantCredits: row?.grantCredits ?? null,
    balance: status.currentCredits,
    activeApiKeys: status.activeApiKeys,
    shape: { ...shape, disposableDomain: shape.disposableDomain || throwawayDomain },
  };
}

function toBriefInput(
  { account, row, campaign }: AccountFacts,
  role: CaseBriefAccountInput['role']
): CaseBriefAccountInput {
  return {
    account,
    role,
    displayName: row?.name ?? null,
    emailDomain: row?.email ? emailDomainOf(row.email.trim().toLowerCase()) : null,
    deviceKeys: row ? userService.deviceKeysOf(row.devices) : [],
    signupIp: row?.signupIp ?? null,
    signupAsn: row?.signupAsn ?? null,
    hostingNetwork: row?.hostingNetwork ?? null,
    campaign,
  };
}

function caseUsage(profiles: readonly IUserSpendProfile[]): DetectionCaseUsage {
  const byModel = new Map<string | null, { model: string | null; credits: number; calls: number }>();
  let credits = 0;
  let firstChargeAt: Date | null = null;
  let lastChargeAt: Date | null = null;
  for (const profile of profiles) {
    credits += profile.totalCredits;
    if (!firstChargeAt || profile.firstSpendAt < firstChargeAt) firstChargeAt = profile.firstSpendAt;
    if (!lastChargeAt || profile.lastSpendAt > lastChargeAt) lastChargeAt = profile.lastSpendAt;
    for (const { model, credits: modelCredits, events } of profile.byModel) {
      const entry = byModel.get(model) ?? { model, credits: 0, calls: 0 };
      entry.credits += modelCredits;
      entry.calls += events;
      byModel.set(model, entry);
    }
  }
  const models = [...byModel.values()]
    .sort((a, b) => b.credits - a.credits || (a.model ?? '').localeCompare(b.model ?? ''))
    .slice(0, DETECTION_CASE_USAGE_TOP_MODELS);
  const listed = models.reduce((sum, entry) => sum + entry.credits, 0);
  return {
    credits,
    chargedAccounts: profiles.length,
    firstChargeAt,
    lastChargeAt,
    models,
    otherCredits: Math.max(0, credits - listed),
  };
}

/** Device keys that two or more accounts of one case share: the only keys whose spread matters. */
function sharedDeviceKeys(cases: readonly CaseBriefAccountInput[][]): Set<string> {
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
  onEvidenceReadError: OnEvidenceReadError
): Promise<(deviceKey: string) => boolean> {
  if (keys.size === 0) return () => true;
  const devices = [...facts.values()].flatMap(fact => fact.row?.devices ?? []);
  try {
    const spread = await deps.deviceSpread(devices, keys);
    return key => (spread.get(key) ?? 0) >= COMMON_DEVICE_MIN_NETWORKS;
  } catch (error) {
    onEvidenceReadError('deviceBaseline', error);
    return () => true;
  }
}

export async function loadCaseBriefs(
  input: {
    items: readonly ShadowDetectionItem[];
    burstPeers: readonly ShadowDetectionBurstPeers[];
    /** From shadowDetectionRepository.listContext: every account the items and peers name, with its API key count. */
    accounts: readonly ShadowDetectionAccount[];
    /** Called for each evidence read that fails; the briefs are still built, without what it would prove. */
    onEvidenceReadError: OnEvidenceReadError;
  },
  deps: CaseBriefDeps = liveCaseBriefDeps
): Promise<CaseBriefs> {
  const ids = input.accounts.map(account => account.userId);
  const since = new Date(deps.now().getTime() - SPEND_LOOKBACK_MS);
  const [rows, spend] = await Promise.all([deps.loadAccounts(ids), deps.spendByUsers(ids, since)]);
  const { accounts: campaignAccounts } = await readCampaignAccounts(
    rows,
    { onReadError: input.onEvidenceReadError },
    deps
  );
  const rowById = new Map(rows.map(row => [row.userId, row]));
  const facts = new Map<string, AccountFacts>(
    input.accounts.map(status => {
      const row = rowById.get(status.userId);
      const campaign = campaignAccounts.get(status.userId) ?? null;
      const spent = spend[status.userId]?.totalCredits ?? 0;
      const account = toCaseAccount(status, row, spent, campaign?.throwawayDomain ?? false);
      return [status.userId, { account, row: row ?? null, campaign }];
    })
  );
  const peersOf = new Map(input.burstPeers.map(peers => [peers.detectionId, peers.userIds]));
  const cases = input.items.map(item => {
    const named = item.userIds.flatMap(id => facts.get(id) ?? []).map(fact => toBriefInput(fact, 'named'));
    const peers = (peersOf.get(item.id) ?? [])
      .filter(id => !item.userIds.includes(id))
      .flatMap(id => facts.get(id) ?? [])
      .map(fact => toBriefInput(fact, 'peer'));
    const members = [...named, ...peers];
    const usage = caseUsage(members.flatMap(member => spend[member.account.userId] ?? []));
    return { detectionId: item.id, members, links: item.group?.links, usage };
  });
  const isCommonDevice = await commonDeviceGuard(
    facts,
    sharedDeviceKeys(cases.map(entry => entry.members)),
    deps,
    input.onEvidenceReadError
  );
  const briefs = cases.map(({ detectionId, members, links, usage }) => ({
    detectionId,
    brief: { ...buildDetectionCaseBrief(members, { isCommonDevice, links }), usage },
  }));
  return { caseAccounts: [...facts.values()].map(fact => fact.account), briefs };
}
