import {
  detectionCaseBriefSchema,
  type AccountCampaignLink,
  type DetectionCaseAccount,
  type DetectionCaseAction,
  type DetectionCaseBrief,
  type DetectionCaseExclusion,
  type DetectionCaseMember,
  type DetectionCaseReason,
  type DetectionCaseReasonKey,
  type DetectionCaseShape,
} from '@bike4mind/common';
import {
  CAMPAIGN_MIN_ACCOUNTS,
  campaignFacts,
  randomUsernameSeries,
  sharedUsernamePattern,
  type CampaignAccount,
  type CampaignFacts,
} from '../campaignFacts/campaignFacts';
import { matchedSetupGroup } from '../campaignFacts/matchedSetupGroup';

/**
 * The deterministic case brief for one detection (contract: b4m-core/common/src/schemas/detectionCaseBrief.ts).
 * Pure: the loader (loadCaseBriefs.ts) reads the accounts. Conservative by design, precision over recall.
 * likely_abuse has these routes, and IP or carrier alone is never one:
 * - Device: 2+ accounts on one uncommon device AND a farming marker on those accounts: a disposable or
 *   alias domain, or shape markers (random plus-tags, dotted Gmail, generated local parts, keyboard-mash
 *   usernames) on 2+ of them or on the newest while a sibling drained its grant. A device is only a link when it is uncommon: the same spread-across-
 *   networks guard as the ban-evasion rule (b4m-core/services/src/userService/deviceLinkage.ts), since a
 *   mainstream profile (one managed laptop model on one browser build) is shared by strangers.
 *   It recommends suspending only the linked accounts that carry a marker or drained a grant.
 * - Throwaway domain: 3+ accounts on one throwaway mail domain AND, among them, one username pattern on
 *   3+, one group of 3+ that all matched each other's setup steps, or a member suspended for abuse. It
 *   recommends suspending every active account on that domain. A shared company domain is never enough: colleagues share one too.
 * - Username series: 3+ accounts whose usernames are one prefix plus a random suffix (randomUsernameSeries).
 * - Alias subdomain: 3+ accounts on one per-user subdomain of a privacy relay, which one person controls.
 *   The relay's own domain never counts: unrelated people hide an inbox behind it.
 * - Same device: 3+ accounts on one uncommon device that signed up within SAME_DEVICE_WINDOW_MINUTES.
 *   These three recommend suspending the active accounts that met them.
 * - Larger case: every account the detection names qualified under a route above in another detection.
 *   The loader finds that detection and never offers one that was itself only part of a larger case.
 * Every other active account in the case is listed with the reason it was left out.
 * - likely_legitimate needs the same name across accounts, no marker at all and little spend.
 * - Everything else needs a human look.
 * Spend is always usage-event spend: a balance of 0 can be a withheld grant, never proof of spend.
 */

/** A sibling that spent at least this share of its grant counts as having drained it. */
export const DRAINED_GRANT_SHARE = 0.5;
/** Total case spend under this share of one grant counts as little spend. */
export const LITTLE_SPEND_SHARE = 0.1;

/** Signups this close together on one device read as one sitting (minutes). */
export const SAME_DEVICE_WINDOW_MINUTES = 60;

const MINUTE_MS = 60_000;

/** What the routes read of an account: enough to judge a case without the facts its brief displays. */
export type CaseEvidenceInput = {
  account: Pick<DetectionCaseAccount, 'userId' | 'signedUpAt' | 'spent30d' | 'grantCredits' | 'shape'>;
  emailDomain: string | null;
  /** Normalized device keys from sign-ins (userService.deviceKeysOf). */
  deviceKeys: readonly string[];
  /** What campaignFacts.ts compares; null when the account has no user record. */
  campaign: CampaignAccount | null;
};

export type CaseBriefAccountInput = CaseEvidenceInput & {
  account: DetectionCaseAccount;
  role: DetectionCaseMember['role'];
  /** Server-only: the profile name, compared but never sent. */
  displayName: string | null;
  signupIp: string | null;
  signupAsn: number | null;
  /** Whether the signup network is hosting (datacenter or anonymous IP); null when unknown. */
  hostingNetwork: boolean | null;
};

export type CaseEvidenceOptions = {
  /**
   * Whether a device key is a mainstream profile that cannot link accounts. The loader answers from
   * the baseline network spread and answers true for every key when the spread could not be read.
   */
  isCommonDevice: (deviceKey: string) => boolean;
  /** The pair links the detection recorded; matching setup steps are read from them. */
  links?: readonly AccountCampaignLink[];
};

export type CaseBriefOptions = CaseEvidenceOptions & {
  /** Another detection in which every account this one names qualified, with how many accounts it names. */
  largerCase?: { accounts: number } | null;
};

type Reasons = DetectionCaseReason[];

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`;
const credits = (value: number) => Math.round(value).toLocaleString('en-US');

type DeviceLinks = {
  linked: ReadonlySet<string>;
  /** The accounts on each uncommon device two or more of them share. */
  devices: readonly ReadonlySet<string>[];
  commonOnly: boolean;
};

function deviceLinks(accounts: readonly CaseEvidenceInput[], options: CaseEvidenceOptions): DeviceLinks {
  const owners = new Map<string, Set<string>>();
  for (const { account, deviceKeys } of accounts) {
    for (const key of new Set(deviceKeys)) {
      owners.set(key, (owners.get(key) ?? new Set()).add(account.userId));
    }
  }
  const shared = [...owners].filter(([, ids]) => ids.size >= 2);
  const devices = shared.filter(([key]) => !options.isCommonDevice(key)).map(([, ids]) => ids);
  const linked = new Set(devices.flatMap(ids => [...ids]));
  return { linked, devices, commonOnly: shared.length > 0 && linked.size === 0 };
}

function sharesNetwork(accounts: readonly CaseBriefAccountInput[]): boolean {
  const seen = (values: (string | number | null)[]) => {
    const present = values.filter(value => value !== null);
    return new Set(present).size < present.length;
  };
  return seen(accounts.map(input => input.signupIp)) || seen(accounts.map(input => input.signupAsn));
}

function gapMinutes(input: CaseBriefAccountInput, accounts: readonly CaseBriefAccountInput[]): number | null {
  const at = input.account.signedUpAt?.getTime();
  if (at === undefined) return null;
  const gaps = accounts
    .filter(other => other.account.userId !== input.account.userId && other.account.signedUpAt)
    .map(other => Math.abs(other.account.signedUpAt!.getTime() - at) / MINUTE_MS);
  return gaps.length === 0 ? null : Math.round(Math.min(...gaps));
}

const normalizeName = (name: string | null) => name?.normalize('NFC').trim().toLowerCase().replace(/\s+/g, ' ') || null;

function nameMatch(
  accounts: readonly CaseBriefAccountInput[]
): 'same_name' | 'same_first_name' | 'distinct_names' | null {
  const names = accounts.map(input => normalizeName(input.displayName));
  if (names.some(name => name === null)) return null;
  if (new Set(names).size === 1) return 'same_name';
  const firstNames = names.map(name => name!.split(' ')[0]);
  return new Set(firstNames).size === 1 ? 'same_first_name' : 'distinct_names';
}

const SHAPE_MARKERS = ['randomPlusTag', 'dottedGmail', 'generatedLocalPart', 'keyboardMashUsername'] as const;
const MARKER_REASONS: readonly { flag: keyof DetectionCaseShape; key: DetectionCaseReasonKey; label: string }[] = [
  { flag: 'disposableDomain', key: 'disposable_domain', label: 'Disposable email domain' },
  { flag: 'aliasDomain', key: 'alias_domain', label: 'Personal alias subdomain' },
  { flag: 'randomPlusTag', key: 'random_plus_tags', label: 'Random plus-tag' },
  { flag: 'dottedGmail', key: 'dotted_gmail', label: 'Dotted Gmail variant' },
  { flag: 'keyboardMashUsername', key: 'keyboard_mash_username', label: 'Keyboard-mash username' },
  { flag: 'generatedLocalPart', key: 'generated_local_part', label: 'Generated-looking address' },
];

const hasShapeMarker = (shape: DetectionCaseShape) => SHAPE_MARKERS.some(flag => shape[flag]);
const hasAnyMarker = (shape: DetectionCaseShape) => MARKER_REASONS.some(({ flag }) => shape[flag]);

const isDomainFlag = (flag: keyof DetectionCaseShape) => flag === 'disposableDomain' || flag === 'aliasDomain';

/** `onListedDomain` are the accounts a throwaway-domain or alias-domain line already covers. */
function markerReasons(scope: readonly CaseEvidenceInput[], onListedDomain: ReadonlySet<string>): Reasons {
  return MARKER_REASONS.flatMap(({ flag, key, label }) => {
    const marked = scope.filter(
      input => input.account.shape[flag] && !(isDomainFlag(flag) && onListedDomain.has(input.account.userId))
    );
    if (marked.length === 0) return [];
    const domains = [...new Set(marked.flatMap(input => input.emailDomain ?? []))];
    const where = flag === 'disposableDomain' && domains.length > 0 ? ` (${domains.join(', ')})` : '';
    return [{ key, text: `${label}${where} on ${plural(marked.length, 'account')}` }];
  });
}

function newestOf(scope: readonly CaseEvidenceInput[]): CaseEvidenceInput | null {
  const dated = scope.filter(input => input.account.signedUpAt);
  if (dated.length === 0) return null;
  return dated.reduce((newest, input) => (input.account.signedUpAt! > newest.account.signedUpAt! ? input : newest));
}

const drainedGrant = ({ account }: CaseEvidenceInput) =>
  account.grantCredits !== null &&
  account.grantCredits > 0 &&
  account.spent30d >= DRAINED_GRANT_SHARE * account.grantCredits;

function drainedSibling(scope: readonly CaseEvidenceInput[], newest: CaseEvidenceInput | null) {
  return scope.find(input => input !== newest && drainedGrant(input));
}

/** Evidence of its own on a device-linked account; a linked sibling with none is never acted on. */
const hasOwnEvidence = (input: CaseEvidenceInput) => hasAnyMarker(input.account.shape) || drainedGrant(input);

type FarmingEvidence = { farming: boolean; reasons: Reasons };

function farmingEvidence(scope: readonly CaseEvidenceInput[], onListedDomain: ReadonlySet<string>): FarmingEvidence {
  const reasons = markerReasons(scope, onListedDomain);
  const domainMarker = scope.some(input => input.account.shape.disposableDomain || input.account.shape.aliasDomain);
  const shapeMarked = scope.filter(input => hasShapeMarker(input.account.shape));
  const newest = newestOf(scope);
  const drained = drainedSibling(scope, newest);
  if (drained) {
    reasons.push({
      key: 'sibling_drained_grant',
      text: `A sibling account spent ${credits(drained.account.spent30d)} of its ${credits(drained.account.grantCredits!)} credit grant`,
    });
  }
  const newestMarkedWhileDrained = !!newest && !!drained && hasShapeMarker(newest.account.shape);
  return { farming: domainMarker || shapeMarked.length >= 2 || newestMarkedWhileDrained, reasons };
}

function spendReason(accounts: readonly CaseBriefAccountInput[]): { little: boolean; reason: DetectionCaseReason } {
  const total = accounts.reduce((sum, input) => sum + input.account.spent30d, 0);
  const grants = accounts.flatMap(input => input.account.grantCredits ?? []);
  const grant = grants.length > 0 ? Math.max(...grants) : null;
  const little = grant !== null && grant > 0 ? total < LITTLE_SPEND_SHARE * grant : total === 0;
  return little
    ? { little, reason: { key: 'little_spend', text: `Little spend: ${credits(total)} credits in total over 30 days` } }
    : { little, reason: { key: 'significant_spend', text: `Spent ${credits(total)} credits in total over 30 days` } };
}

function deviceReason(
  { linked, devices, commonOnly }: DeviceLinks,
  network: boolean,
  hosting: boolean
): DetectionCaseReason {
  if (linked.size >= 2) {
    // Counted per device: accounts on different shared devices are not on "the same" one.
    const most = Math.max(...devices.map(ids => ids.size));
    const text =
      most === linked.size
        ? `${plural(most, 'account')} signed in from the same device`
        : `${plural(linked.size, 'account')} share a device with another account here, at most ${most} on one device`;
    return { key: 'shared_device', text };
  }
  if (commonOnly) {
    return {
      key: 'common_device',
      text: 'The only shared device is a common model and browser build, which strangers share',
    };
  }
  if (network && !hosting) {
    return {
      key: 'shared_carrier_network',
      text: 'Same home or mobile carrier network with no shared device; carriers put many people behind one address',
    };
  }
  if (network) return { key: 'ip_only_match', text: 'Linked by network only, with no shared device' };
  return { key: 'no_shared_device', text: 'No shared device between the accounts' };
}

const NAME_TEXT = {
  same_name: 'Same name on every account',
  same_first_name: 'Same first name on every account',
  distinct_names: 'Different names on the accounts',
} as const;

const throwawayGroups = (facts: CampaignFacts) =>
  facts.throwawayDomains.filter(group => group.userIds.size >= CAMPAIGN_MIN_ACCOUNTS);

const intersection = (ids: ReadonlySet<string>, others: ReadonlySet<string>) =>
  new Set([...ids].filter(id => others.has(id)));

/** One line per campaign fact that holds, over the whole case. */
function campaignReasons(facts: CampaignFacts): Reasons {
  const reasons: Reasons = [];
  const groups = throwawayGroups(facts);
  if (groups.length > 0) {
    const count = groups.reduce((sum, group) => sum + group.userIds.size, 0);
    const where = groups.length === 1 ? 'one throwaway domain' : `${groups.length} throwaway domains`;
    reasons.push({
      key: 'throwaway_domain_group',
      text: `${plural(count, 'account')} on ${where} (${groups.map(group => group.domain).join(', ')})`,
    });
  }
  if (facts.usernamePattern.size >= CAMPAIGN_MIN_ACCOUNTS) {
    reasons.push({ key: 'username_pattern', text: `${facts.usernamePattern.size} usernames follow the same pattern` });
  }
  const suspended = facts.suspendedForAbuse.size;
  if (suspended > 0) {
    reasons.push({
      key: 'suspended_for_abuse',
      text: `${plural(suspended, 'account')} in this group ${suspended === 1 ? 'is' : 'are'} already suspended for abuse`,
    });
  }
  return reasons;
}

/** The accounts that met a route, with the reasons its headline draws on. */
type GroupRoute = { userIds: ReadonlySet<string>; reasons: Reasons };
type ThrowawayRoute = GroupRoute & { matchingSetup: Reasons };

/**
 * The accounts on every throwaway domain that meets the second route; null when none does. Each domain
 * has to meet it with its own accounts, so evidence elsewhere in the case never reaches them.
 */
function throwawayRoute(
  accounts: readonly CampaignAccount[],
  facts: CampaignFacts,
  links: readonly AccountCampaignLink[] | undefined
): ThrowawayRoute | null {
  const domains = throwawayGroups(facts).map(({ userIds }) => ({
    userIds,
    sameSetup: matchedSetupGroup(links, userIds).length,
  }));
  const qualifying = domains.filter(
    ({ userIds, sameSetup }) =>
      sharedUsernamePattern(accounts.filter(account => userIds.has(account.userId))).size >= CAMPAIGN_MIN_ACCOUNTS ||
      sameSetup >= CAMPAIGN_MIN_ACCOUNTS ||
      intersection(userIds, facts.suspendedForAbuse).size > 0
  );
  if (qualifying.length === 0) return null;
  const userIds = new Set(qualifying.flatMap(group => [...group.userIds]));
  // The largest single group: groups on different domains never add up.
  const sameSetup = Math.max(...qualifying.map(domain => domain.sameSetup));
  const setupReasons: Reasons =
    sameSetup >= CAMPAIGN_MIN_ACCOUNTS
      ? [{ key: 'matching_setup_steps', text: `${sameSetup} accounts ran the same setup steps at matching times` }]
      : [];
  // Read over the route's own accounts, so the headline never cites evidence held by others in the case.
  const own = campaignReasons(campaignFacts(accounts.filter(account => userIds.has(account.userId))));
  return { userIds, reasons: [...own, ...setupReasons], matchingSetup: setupReasons };
}

/** Whether a group holds an account the detection names; asked of each group, before any are merged. */
type ConcernsNamed = (userIds: ReadonlySet<string>) => boolean;

function usernameSeriesRoute(accounts: readonly CampaignAccount[], concernsNamed: ConcernsNamed): GroupRoute | null {
  const series = randomUsernameSeries(accounts).filter(concernsNamed);
  if (series.length === 0) return null;
  const userIds = new Set(series.flatMap(ids => [...ids]));
  const pattern = series.length === 1 ? 'the same pattern' : `${series.length} patterns`;
  return { userIds, reasons: [{ key: 'username_pattern', text: `${userIds.size} usernames follow ${pattern}` }] };
}

function aliasDomainRoute(accounts: readonly CaseEvidenceInput[], concernsNamed: ConcernsNamed): GroupRoute | null {
  const byDomain = new Map<string, Set<string>>();
  for (const { account, emailDomain } of accounts) {
    if (!emailDomain || !account.shape.aliasDomain) continue;
    byDomain.set(emailDomain, (byDomain.get(emailDomain) ?? new Set()).add(account.userId));
  }
  const groups = [...byDomain].filter(([, ids]) => ids.size >= CAMPAIGN_MIN_ACCOUNTS && concernsNamed(ids));
  if (groups.length === 0) return null;
  const count = groups.reduce((sum, [, ids]) => sum + ids.size, 0);
  const where = groups.length === 1 ? 'one personal alias domain' : `${groups.length} personal alias domains`;
  return {
    userIds: new Set(groups.flatMap(([, ids]) => [...ids])),
    reasons: [
      {
        key: 'alias_domain_group',
        text: `${plural(count, 'account')} on ${where} (${groups.map(([domain]) => domain).join(', ')})`,
      },
    ],
  };
}

/** Per device, the accounts in a run of CAMPAIGN_MIN_ACCOUNTS+ signups inside the window. */
function sameDeviceGroups(
  accounts: readonly CaseEvidenceInput[],
  { devices }: DeviceLinks,
  concernsNamed: ConcernsNamed
): readonly ReadonlySet<string>[] {
  const met = devices.map(ids => {
    const onDevice = new Set<string>();
    const signups = accounts
      .filter(({ account }) => ids.has(account.userId))
      .flatMap(({ account }) => (account.signedUpAt ? [{ id: account.userId, at: account.signedUpAt.getTime() }] : []));
    for (const { at } of signups) {
      const run = signups.filter(other => other.at >= at && other.at - at <= SAME_DEVICE_WINDOW_MINUTES * MINUTE_MS);
      if (run.length >= CAMPAIGN_MIN_ACCOUNTS) for (const { id } of run) onDevice.add(id);
    }
    return onDevice;
  });
  return met.filter(concernsNamed);
}

const isPatternReason = (reason: DetectionCaseReason) => reason.key === 'username_pattern';

type CaseEvidence = {
  device: DeviceLinks;
  facts: CampaignFacts;
  /** The marker evidence on the device-linked accounts; null when it falls short of the device route. */
  deviceFarming: FarmingEvidence | null;
  throwaway: ThrowawayRoute | null;
  alias: GroupRoute | null;
  /** The campaign facts of the whole case, one line each. */
  campaign: Reasons;
  /** Reasons of the routes that rest on a group rather than a device, in headline order, one per key. */
  groupReasons: Reasons;
  /** Accounts that met any route except the device route, whose action is per account (abuseAction). */
  groupIds: ReadonlySet<string>;
  /** The accounts that met the same-device route, as links of their own; null when none did. */
  sameDevice: DeviceLinks | null;
  /** Accounts a throwaway-domain or alias-domain line already covers. */
  onListedDomain: ReadonlySet<string>;
};

/**
 * Which routes the accounts meet on their own evidence. Each series, alias domain and shared device needs one
 * of the `named` accounts in it: a group among its signup neighbours says nothing about the detection.
 */
function caseEvidence(
  accounts: readonly CaseEvidenceInput[],
  options: CaseEvidenceOptions,
  named: ReadonlySet<string> = new Set(accounts.map(input => input.account.userId))
): CaseEvidence {
  const concernsNamed: ConcernsNamed = ids => intersection(ids, named).size > 0;
  const device = deviceLinks(accounts, options);
  const campaignAccounts = accounts.flatMap(input => input.campaign ?? []);
  const facts = campaignFacts(campaignAccounts);
  const throwaway = throwawayRoute(campaignAccounts, facts, options.links);
  const series = usernameSeriesRoute(campaignAccounts, concernsNamed);
  const alias = aliasDomainRoute(accounts, concernsNamed);
  const deviceGroups = sameDeviceGroups(accounts, device, concernsNamed);
  const sameDeviceIds = new Set(deviceGroups.flatMap(ids => [...ids]));
  const onListedDomain = new Set([
    ...throwawayGroups(facts).flatMap(group => [...group.userIds]),
    ...(alias?.userIds ?? []),
  ]);
  const linked = accounts.filter(input => device.linked.has(input.account.userId));
  const farming = linked.length >= 2 ? farmingEvidence(linked, onListedDomain) : null;
  const routes = [throwaway, series, alias].filter((route): route is GroupRoute => route !== null);
  // The series line replaces the looser pattern line, whose count can include accounts that did not qualify.
  const seriesReason = throwaway?.reasons.some(isPatternReason) ? undefined : series?.reasons[0];
  const reasons = routes.flatMap(route => route.reasons);
  return {
    device,
    facts,
    deviceFarming: farming?.farming ? farming : null,
    throwaway,
    alias,
    campaign: campaignReasons(facts).map(reason => (isPatternReason(reason) && seriesReason) || reason),
    groupReasons: reasons.filter((reason, index) => reasons.findIndex(other => other.key === reason.key) === index),
    groupIds: new Set([...routes.flatMap(route => [...route.userIds]), ...sameDeviceIds]),
    sameDevice: sameDeviceIds.size > 0 ? { linked: sameDeviceIds, devices: deviceGroups, commonOnly: false } : null,
    onListedDomain,
  };
}

/**
 * The accounts that met a likely_abuse route on this case's own evidence; empty when none did. A case
 * member that did not qualify is never in it, so a smaller detection about that member proves nothing.
 */
export function qualifyingAccounts(
  accounts: readonly CaseEvidenceInput[],
  options: CaseEvidenceOptions
): ReadonlySet<string> {
  const { device, deviceFarming, groupIds } = caseEvidence(accounts, options);
  const onDevice = deviceFarming
    ? accounts.filter(input => device.linked.has(input.account.userId) && hasOwnEvidence(input))
    : [];
  return new Set([...groupIds, ...onDevice.map(input => input.account.userId)]);
}

function abuseAction(scope: readonly CaseBriefAccountInput[]): DetectionCaseAction {
  const domains = new Set(scope.map(input => input.emailDomain));
  const [domain] = domains;
  // Already suspended or deleted accounts need no action; a domain with none left active falls through to none.
  const activeIds = scope.filter(input => input.account.status === 'active').map(input => input.account.userId);
  if (
    domains.size === 1 &&
    domain &&
    activeIds.length > 0 &&
    scope.every(input => input.account.shape.disposableDomain)
  ) {
    return { kind: 'block_domain', domain, userIds: activeIds };
  }
  // Only accounts with evidence of their own: a linked sibling with neither stays visible, unrecommended.
  const suspend = scope
    .filter(input => input.account.status === 'active' && hasOwnEvidence(input))
    .map(input => input.account.userId);
  return suspend.length > 0 ? { kind: 'suspend', userIds: suspend } : { kind: 'none' };
}

/** Adds every active account of the group routes to the device route's action. */
function withGroupAccounts(
  accounts: readonly CaseBriefAccountInput[],
  deviceAction: DetectionCaseAction,
  groupIds: ReadonlySet<string>
): DetectionCaseAction {
  const covered = new Set(deviceAction.kind === 'none' ? [] : deviceAction.userIds);
  const userIds = accounts
    .filter(({ account }) => account.status === 'active')
    .map(({ account }) => account.userId)
    .filter(id => covered.has(id) || groupIds.has(id));
  // A domain block stays while every account to cover is on that domain: it suspends them and stops the next.
  const domains = new Map(accounts.map(input => [input.account.userId, input.emailDomain]));
  if (deviceAction.kind === 'block_domain' && userIds.every(id => domains.get(id) === deviceAction.domain)) {
    return { ...deviceAction, userIds };
  }
  if (userIds.length === covered.size) return deviceAction;
  return { kind: 'suspend', userIds };
}

/** The active accounts in the case that `action` leaves out, each with why. */
function actionExclusions(
  accounts: readonly CaseBriefAccountInput[],
  linked: readonly CaseBriefAccountInput[],
  action: DetectionCaseAction,
  offScope: (userId: string) => DetectionCaseExclusion['reason']
): DetectionCaseExclusion[] {
  const covered = new Set(action.kind === 'none' ? [] : action.userIds);
  const linkedIds = new Set(linked.map(input => input.account.userId));
  return accounts
    .filter(input => input.account.status === 'active' && !covered.has(input.account.userId))
    .map(({ account }) => ({
      userId: account.userId,
      reason: linkedIds.has(account.userId) ? 'no_own_evidence' : offScope(account.userId),
    }));
}

function closeSignupReason(members: readonly DetectionCaseMember[]): DetectionCaseReason | null {
  const gaps = members.flatMap(member => member.gapMinutes ?? []);
  if (gaps.length === 0) return null;
  const gap = Math.min(...gaps);
  return { key: 'close_signups', text: `Signed up ${gap < 1 ? 'under a minute' : plural(gap, 'minute')} apart` };
}

/** A case with no evidence of its own whose accounts all qualified in a larger one. */
function largerCaseBrief(
  accounts: readonly CaseBriefAccountInput[],
  members: DetectionCaseMember[],
  largerCase: { accounts: number },
  context: Reasons
): DetectionCaseBrief {
  const named = accounts.filter(input => input.role === 'named');
  const size = `${largerCase.accounts}-account case`;
  const subject = named.length === 1 ? 'This account is' : 'These accounts are';
  const active = named.filter(input => input.account.status === 'active').map(input => input.account.userId);
  const action: DetectionCaseAction = active.length > 0 ? { kind: 'suspend', userIds: active } : { kind: 'none' };
  return parse({
    conclusion: 'likely_abuse',
    headline: `Part of a ${size}`,
    reasons: [
      { key: 'part_of_larger_case', text: `${subject} in a ${size} that reads as likely abuse` },
      ...context,
      spendReason(accounts).reason,
    ],
    members,
    recommendedAction: action,
    excludedFromAction: actionExclusions(accounts, [], action, () => 'not_in_qualifying_group'),
  });
}

function abuseHeadline(evidence: CaseEvidence, device: DetectionCaseReason, campaign: Reasons): string {
  const { deviceFarming, groupReasons, sameDevice } = evidence;
  if (groupReasons.length > 0) {
    const cited = sameDevice ? [...groupReasons, device] : groupReasons;
    return cited
      .slice(0, 2)
      .map(reason => reason.text)
      .join('; ');
  }
  if (!deviceFarming) return device.text;
  const { linked, devices } = evidence.device;
  const marker = (deviceFarming.reasons[0] ?? campaign[0])?.text.toLowerCase() ?? 'farming markers';
  const onOne = devices.some(ids => ids.size === linked.size);
  return `${onOne ? `${plural(linked.size, 'account')} on one device` : device.text}; ${marker}`;
}

/** Why an active account outside the device route's scope is left out of the action. */
function offScopeReason(evidence: CaseEvidence, userId: string): DetectionCaseExclusion['reason'] {
  const { throwaway, groupIds, facts } = evidence;
  if (groupIds.size === 0) return 'not_device_linked';
  const throwawayOnly = throwaway !== null && [...groupIds].every(id => throwaway.userIds.has(id));
  if (!throwawayOnly) return 'not_in_qualifying_group';
  return throwawayGroups(facts).some(group => group.userIds.has(userId))
    ? 'throwaway_domain_only'
    : 'not_on_throwaway_domain';
}

export function buildDetectionCaseBrief(
  accounts: readonly CaseBriefAccountInput[],
  options: CaseBriefOptions
): DetectionCaseBrief {
  const named = new Set(accounts.filter(input => input.role === 'named').map(input => input.account.userId));
  const evidence = caseEvidence(accounts, options, named);
  const { campaign, onListedDomain } = evidence;
  const deviceLinked = evidence.device.linked;
  const members: DetectionCaseMember[] = accounts.map(input => ({
    userId: input.account.userId,
    role: input.role,
    gapMinutes: gapMinutes(input, accounts),
    sharesDevice: deviceLinked.has(input.account.userId),
  }));

  if (accounts.length < 2) {
    const markers = markerReasons(accounts, new Set());
    if (options.largerCase) return largerCaseBrief(accounts, members, options.largerCase, markers);
    const reasons: Reasons = [
      { key: 'single_account', text: 'Only one account in this case, so there is nothing to compare' },
      ...markers,
      spendReason(accounts).reason,
    ];
    return parse({ conclusion: 'needs_review', headline: 'One account; needs a look', reasons, members });
  }

  const linked = accounts.filter(input => deviceLinked.has(input.account.userId));
  const hosting = accounts.some(input => input.hostingNetwork !== false);
  // The device route rests on every linked account; the same-device route only on the accounts that met it.
  const citedLinks = evidence.deviceFarming ? evidence.device : (evidence.sameDevice ?? evidence.device);
  const device = deviceReason(citedLinks, sharesNetwork(accounts), hosting);
  const spend = spendReason(accounts);
  const match = nameMatch(accounts);
  // Different names say little once the usernames are visibly one series.
  const names = match === 'distinct_names' && campaign.some(reason => reason.key === 'username_pattern') ? null : match;
  const close = closeSignupReason(members);
  const context = [close, names ? { key: names, text: NAME_TEXT[names] } : null].filter(
    (reason): reason is DetectionCaseReason => reason !== null
  );

  const { deviceFarming, throwaway, alias, groupIds, sameDevice } = evidence;
  if (deviceFarming || groupIds.size > 0) {
    const onDevice = deviceFarming ? linked : [];
    const action = withGroupAccounts(accounts, abuseAction(onDevice), groupIds);
    const markers = deviceFarming?.reasons ?? markerReasons(accounts, onListedDomain);
    // A name match is a same-person signal; listed under abuse it would read as evidence for it.
    const shared = [
      ...campaign,
      ...(throwaway?.matchingSetup ?? []),
      ...(alias?.reasons ?? []),
      ...markers,
      ...(close ? [close] : []),
      spend.reason,
    ];
    return parse({
      conclusion: 'likely_abuse',
      headline: abuseHeadline(evidence, device, campaign),
      reasons: deviceFarming || sameDevice ? [device, ...shared] : [...shared, device],
      members,
      recommendedAction: action,
      excludedFromAction: actionExclusions(accounts, onDevice, action, userId => offScopeReason(evidence, userId)),
    });
  }

  if (options.largerCase) {
    const own = [device, ...campaign, ...markerReasons(accounts, onListedDomain), ...(close ? [close] : [])];
    return largerCaseBrief(accounts, members, options.largerCase, own);
  }

  const markers = [...campaign, ...markerReasons(accounts, onListedDomain)];
  const samePerson = names === 'same_name' || names === 'same_first_name';
  if (samePerson && markers.length === 0 && spend.little) {
    return parse({
      conclusion: 'likely_legitimate',
      headline: `${NAME_TEXT[names]}, no farming markers, little spend`,
      reasons: [
        ...context,
        { key: 'no_farming_markers', text: 'No farming markers in the addresses or usernames' },
        spend.reason,
        device,
      ],
      members,
    });
  }

  return parse({
    conclusion: 'needs_review',
    headline: needsReviewHeadline(device, markers, spend.reason),
    reasons: [device, ...markers, ...context, spend.reason],
    members,
  });
}

function needsReviewHeadline(device: DetectionCaseReason, markers: Reasons, spend: DetectionCaseReason): string {
  if (device.key === 'shared_device') {
    return markers.length > 0
      ? 'Same device, but the markers fall short of abuse'
      : 'Same device, but no farming markers';
  }
  if (device.key === 'common_device') return 'Common device model only, no distinctive shared device';
  if (device.key === 'shared_carrier_network') return 'Carrier network match only, no shared device';
  if (device.key === 'ip_only_match') return 'Network match only, no shared device';
  return spend.key === 'significant_spend'
    ? 'No shared device; one or more accounts spent credits'
    : 'No shared device or same-person signal';
}

type BriefDraft =
  | {
      conclusion: 'likely_abuse';
      headline: string;
      reasons: Reasons;
      members: DetectionCaseMember[];
      recommendedAction: DetectionCaseAction;
      excludedFromAction: DetectionCaseExclusion[];
    }
  | {
      conclusion: 'likely_legitimate' | 'needs_review';
      headline: string;
      reasons: Reasons;
      members: DetectionCaseMember[];
    };

function parse(draft: BriefDraft): DetectionCaseBrief {
  switch (draft.conclusion) {
    case 'likely_abuse':
      return detectionCaseBriefSchema.parse({ ...draft, recommendedVerdict: 'confirmed_abuse' });
    case 'likely_legitimate':
      return detectionCaseBriefSchema.parse({
        ...draft,
        recommendedVerdict: 'legitimate_human',
        recommendedAction: { kind: 'none' },
      });
    case 'needs_review':
      return detectionCaseBriefSchema.parse({
        ...draft,
        recommendedVerdict: null,
        recommendedAction: { kind: 'none' },
      });
  }
}
