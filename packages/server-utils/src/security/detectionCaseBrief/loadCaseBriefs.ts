import {
  emailDomainOf,
  type DetectionCaseAccount,
  type DetectionCaseBriefEntry,
  type ShadowDetectionAccount,
  type ShadowDetectionBurstPeers,
  type ShadowDetectionItem,
} from '@bike4mind/common';
import {
  loadCaseBriefAccounts,
  usageEventRepository,
  userApiKeyRepository,
  type CaseBriefAccountRow,
  type IUserSpendProfile,
} from '@bike4mind/database';
import { userService } from '@bike4mind/services';
import { liveDeviceLinkReaders, measureDeviceNetworkSpread } from '../autoContainment/deviceLinkEvaluation';
import { accountShape, maskEmail } from './accountShape';
import { buildDetectionCaseBrief, type CaseBriefAccountInput, type CaseBriefOptions } from './caseBrief';

/**
 * The case briefs for a page of listed detections, in a fixed number of batched reads however many
 * detections are listed: one user read, one spend aggregation and one API key count over every
 * account the detections and their burst peers name, then one baseline read for the devices any case
 * shares, which the common-device guard needs before a shared device counts as a link.
 */

const SPEND_LOOKBACK_MS = 30 * 24 * 60 * 60_000;
const COMMON_DEVICE_MIN_NETWORKS = userService.DEFAULT_DEVICE_LINK_POLICY.commonDeviceMinNetworks;

export type CaseBriefDeps = {
  loadAccounts: (ids: string[]) => Promise<CaseBriefAccountRow[]>;
  spendByUsers: (ids: string[], since: Date) => Promise<Record<string, IUserSpendProfile>>;
  activeApiKeysByUsers: (ids: string[]) => Promise<Record<string, number>>;
  /** Baseline network spread for the given shared device keys (deviceLinkEvaluation.ts). */
  deviceSpread: (devices: userService.DeviceRecord[], keys: Set<string>) => Promise<Map<string, number>>;
  now: () => Date;
};

export const liveCaseBriefDeps: CaseBriefDeps = {
  loadAccounts: ids => loadCaseBriefAccounts(ids),
  spendByUsers: (ids, since) => usageEventRepository.spendProfileByUsers(ids, since, 1),
  activeApiKeysByUsers: ids => userApiKeyRepository.countActiveByUserIds(ids),
  deviceSpread: (devices, keys) =>
    measureDeviceNetworkSpread(devices, keys, COMMON_DEVICE_MIN_NETWORKS, liveDeviceLinkReaders),
  now: () => new Date(),
};

export type CaseBriefs = { caseAccounts: DetectionCaseAccount[]; briefs: DetectionCaseBriefEntry[] };

type AccountFacts = { account: DetectionCaseAccount; row: CaseBriefAccountRow | null };

function toCaseAccount(
  status: ShadowDetectionAccount,
  row: CaseBriefAccountRow | undefined,
  spent: number,
  activeApiKeys: number
): DetectionCaseAccount {
  return {
    userId: status.userId,
    status: status.status,
    maskedEmail: maskEmail(row?.email ?? null),
    username: row?.username ?? null,
    signedUpAt: row?.createdAt ?? null,
    spent30d: Math.round(spent * 100) / 100,
    grantCredits: row?.grantCredits ?? null,
    balance: status.currentCredits,
    activeApiKeys,
    shape: accountShape(row?.email ?? null, row?.username ?? null),
  };
}

function toBriefInput({ account, row }: AccountFacts, role: CaseBriefAccountInput['role']): CaseBriefAccountInput {
  return {
    account,
    role,
    displayName: row?.name ?? null,
    emailDomain: row?.email ? emailDomainOf(row.email.trim().toLowerCase()) : null,
    deviceKeys: row ? userService.deviceKeysOf(row.devices) : [],
    signupIp: row?.signupIp ?? null,
    signupAsn: row?.signupAsn ?? null,
    hostingNetwork: row?.hostingNetwork ?? null,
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
  onDeviceSpreadError: (error: unknown) => void
): Promise<CaseBriefOptions> {
  if (keys.size === 0) return { isCommonDevice: () => true };
  const devices = [...facts.values()].flatMap(fact => fact.row?.devices ?? []);
  try {
    const spread = await deps.deviceSpread(devices, keys);
    return { isCommonDevice: key => (spread.get(key) ?? 0) >= COMMON_DEVICE_MIN_NETWORKS };
  } catch (error) {
    onDeviceSpreadError(error);
    return { isCommonDevice: () => true };
  }
}

export async function loadCaseBriefs(
  input: {
    items: readonly ShadowDetectionItem[];
    burstPeers: readonly ShadowDetectionBurstPeers[];
    /** From shadowDetectionRepository.listContext: every account the items and peers name. */
    accounts: readonly ShadowDetectionAccount[];
    /** Called when the device baseline cannot be read; the briefs are still built, with no device links. */
    onDeviceSpreadError: (error: unknown) => void;
  },
  deps: CaseBriefDeps = liveCaseBriefDeps
): Promise<CaseBriefs> {
  const ids = input.accounts.map(account => account.userId);
  const since = new Date(deps.now().getTime() - SPEND_LOOKBACK_MS);
  const [rows, spend, keys] = await Promise.all([
    deps.loadAccounts(ids),
    deps.spendByUsers(ids, since),
    deps.activeApiKeysByUsers(ids),
  ]);
  const rowById = new Map(rows.map(row => [row.userId, row]));
  const facts = new Map<string, AccountFacts>(
    input.accounts.map(status => {
      const row = rowById.get(status.userId);
      const account = toCaseAccount(status, row, spend[status.userId]?.totalCredits ?? 0, keys[status.userId] ?? 0);
      return [status.userId, { account, row: row ?? null }];
    })
  );
  const peersOf = new Map(input.burstPeers.map(peers => [peers.detectionId, peers.userIds]));
  const cases = input.items.map(item => {
    const named = item.userIds.flatMap(id => facts.get(id) ?? []).map(fact => toBriefInput(fact, 'named'));
    const peers = (peersOf.get(item.id) ?? [])
      .filter(id => !item.userIds.includes(id))
      .flatMap(id => facts.get(id) ?? [])
      .map(fact => toBriefInput(fact, 'peer'));
    return { detectionId: item.id, members: [...named, ...peers] };
  });
  const options = await commonDeviceGuard(
    facts,
    sharedDeviceKeys(cases.map(entry => entry.members)),
    deps,
    input.onDeviceSpreadError
  );
  const briefs = cases.map(({ detectionId, members }) => ({
    detectionId,
    brief: buildDetectionCaseBrief(members, options),
  }));
  return { caseAccounts: [...facts.values()].map(fact => fact.account), briefs };
}
