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
import { accountShape, maskEmail } from './accountShape';
import { buildDetectionCaseBrief, type CaseBriefAccountInput } from './caseBrief';

/**
 * The case briefs for a page of listed detections, in a fixed number of batched reads however many
 * detections are listed: one user read, one spend aggregation and one API key count over every
 * account the detections and their burst peers name.
 */

const SPEND_LOOKBACK_MS = 30 * 24 * 60 * 60_000;

export type CaseBriefDeps = {
  loadAccounts: (ids: string[]) => Promise<CaseBriefAccountRow[]>;
  spendByUsers: (ids: string[], since: Date) => Promise<Record<string, IUserSpendProfile>>;
  activeApiKeysByUsers: (ids: string[]) => Promise<Record<string, number>>;
  now: () => Date;
};

export const liveCaseBriefDeps: CaseBriefDeps = {
  loadAccounts: ids => loadCaseBriefAccounts(ids),
  spendByUsers: (ids, since) => usageEventRepository.spendProfileByUsers(ids, since, 1),
  activeApiKeysByUsers: ids => userApiKeyRepository.countActiveByUserIds(ids),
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
    email: row?.email ?? null,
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

export async function loadCaseBriefs(
  input: {
    items: readonly ShadowDetectionItem[];
    burstPeers: readonly ShadowDetectionBurstPeers[];
    /** From shadowDetectionRepository.listContext: every account the items and peers name. */
    accounts: readonly ShadowDetectionAccount[];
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
  const briefs = input.items.map(item => {
    const named = item.userIds.flatMap(id => facts.get(id) ?? []).map(fact => toBriefInput(fact, 'named'));
    const peers = (peersOf.get(item.id) ?? [])
      .filter(id => !item.userIds.includes(id))
      .flatMap(id => facts.get(id) ?? [])
      .map(fact => toBriefInput(fact, 'peer'));
    return { detectionId: item.id, brief: buildDetectionCaseBrief([...named, ...peers]) };
  });
  return { caseAccounts: [...facts.values()].map(fact => fact.account), briefs };
}
