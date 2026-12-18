import {
  detectionCaseBriefSchema,
  type DetectionCaseAccount,
  type DetectionCaseAction,
  type DetectionCaseBrief,
  type DetectionCaseExclusion,
  type DetectionCaseMember,
  type DetectionCaseReason,
  type DetectionCaseReasonKey,
  type DetectionCaseShape,
} from '@bike4mind/common';

/**
 * The deterministic case brief for one detection (contract: b4m-core/common/src/schemas/detectionCaseBrief.ts).
 * Pure: the loader (loadCaseBriefs.ts) reads the accounts. Conservative by design, precision over recall:
 * - likely_abuse needs 2+ accounts on one uncommon device (IP or carrier alone never counts) AND a
 *   farming marker on those accounts: a disposable or alias domain, or shape markers (random plus-tags,
 *   dotted Gmail, generated local parts, keyboard-mash usernames) on 2+ of them or on the newest while a
 *   sibling drained its grant. A device is only a link when it is uncommon: the same spread-across-
 *   networks guard as the ban-evasion rule (b4m-core/services/src/userService/deviceLinkage.ts), since a
 *   mainstream profile (one managed laptop model on one browser build) is shared by strangers.
 * - A suspend recommendation names only the linked accounts that carry a marker or drained a grant;
 *   every other active account in the case is listed with the reason it was left out.
 * - likely_legitimate needs the same name across accounts, no marker at all and little spend.
 * - Everything else needs a human look.
 * Spend is always usage-event spend: a balance of 0 can be a withheld grant, never proof of spend.
 */

/** A sibling that spent at least this share of its grant counts as having drained it. */
export const DRAINED_GRANT_SHARE = 0.5;
/** Total case spend under this share of one grant counts as little spend. */
export const LITTLE_SPEND_SHARE = 0.1;

const MINUTE_MS = 60_000;

export type CaseBriefAccountInput = {
  account: DetectionCaseAccount;
  role: DetectionCaseMember['role'];
  /** Server-only: the profile name, compared but never sent. */
  displayName: string | null;
  emailDomain: string | null;
  /** Normalized device keys from sign-ins (userService.deviceKeysOf). */
  deviceKeys: readonly string[];
  signupIp: string | null;
  signupAsn: number | null;
  /** Whether the signup network is hosting (datacenter or anonymous IP); null when unknown. */
  hostingNetwork: boolean | null;
};

export type CaseBriefOptions = {
  /**
   * Whether a device key is a mainstream profile that cannot link accounts. The loader answers from
   * the baseline network spread and answers true for every key when the spread could not be read.
   */
  isCommonDevice: (deviceKey: string) => boolean;
};

type Reasons = DetectionCaseReason[];

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`;
const credits = (value: number) => Math.round(value).toLocaleString('en-US');

type DeviceLinks = { linked: Set<string>; commonOnly: boolean };

function deviceLinks(accounts: readonly CaseBriefAccountInput[], options: CaseBriefOptions): DeviceLinks {
  const owners = new Map<string, Set<string>>();
  for (const { account, deviceKeys } of accounts) {
    for (const key of new Set(deviceKeys)) {
      owners.set(key, (owners.get(key) ?? new Set()).add(account.userId));
    }
  }
  const shared = [...owners].filter(([, ids]) => ids.size >= 2);
  const linking = shared.filter(([key]) => !options.isCommonDevice(key));
  const linked = new Set(linking.flatMap(([, ids]) => [...ids]));
  return { linked, commonOnly: shared.length > 0 && linked.size === 0 };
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

function markerReasons(scope: readonly CaseBriefAccountInput[]): Reasons {
  return MARKER_REASONS.flatMap(({ flag, key, label }) => {
    const marked = scope.filter(input => input.account.shape[flag]);
    if (marked.length === 0) return [];
    const domains = [...new Set(marked.flatMap(input => input.emailDomain ?? []))];
    const where = flag === 'disposableDomain' && domains.length > 0 ? ` (${domains.join(', ')})` : '';
    return [{ key, text: `${label}${where} on ${plural(marked.length, 'account')}` }];
  });
}

function newestOf(scope: readonly CaseBriefAccountInput[]): CaseBriefAccountInput | null {
  const dated = scope.filter(input => input.account.signedUpAt);
  if (dated.length === 0) return null;
  return dated.reduce((newest, input) => (input.account.signedUpAt! > newest.account.signedUpAt! ? input : newest));
}

const drainedGrant = ({ account }: CaseBriefAccountInput) =>
  account.grantCredits !== null &&
  account.grantCredits > 0 &&
  account.spent30d >= DRAINED_GRANT_SHARE * account.grantCredits;

function drainedSibling(scope: readonly CaseBriefAccountInput[], newest: CaseBriefAccountInput | null) {
  return scope.find(input => input !== newest && drainedGrant(input));
}

type FarmingEvidence = { farming: boolean; reasons: Reasons };

function farmingEvidence(scope: readonly CaseBriefAccountInput[]): FarmingEvidence {
  const reasons = markerReasons(scope);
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
  deviceLinked: number,
  commonOnly: boolean,
  network: boolean,
  hosting: boolean
): DetectionCaseReason {
  if (deviceLinked >= 2) {
    return { key: 'shared_device', text: `${plural(deviceLinked, 'account')} signed in from the same device` };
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
    .filter(input => input.account.status === 'active' && (hasAnyMarker(input.account.shape) || drainedGrant(input)))
    .map(input => input.account.userId);
  return suspend.length > 0 ? { kind: 'suspend', userIds: suspend } : { kind: 'none' };
}

/** The active accounts in the case that `action` leaves out, each with why. */
function actionExclusions(
  accounts: readonly CaseBriefAccountInput[],
  linked: readonly CaseBriefAccountInput[],
  action: DetectionCaseAction
): DetectionCaseExclusion[] {
  const covered = new Set(action.kind === 'none' ? [] : action.userIds);
  const linkedIds = new Set(linked.map(input => input.account.userId));
  return accounts
    .filter(input => input.account.status === 'active' && !covered.has(input.account.userId))
    .map(({ account }) => ({
      userId: account.userId,
      reason: linkedIds.has(account.userId) ? 'no_own_evidence' : 'not_device_linked',
    }));
}

function closeSignupReason(members: readonly DetectionCaseMember[]): DetectionCaseReason | null {
  const gaps = members.flatMap(member => member.gapMinutes ?? []);
  if (gaps.length === 0) return null;
  const gap = Math.min(...gaps);
  return { key: 'close_signups', text: `Signed up ${gap < 1 ? 'under a minute' : plural(gap, 'minute')} apart` };
}

export function buildDetectionCaseBrief(
  accounts: readonly CaseBriefAccountInput[],
  options: CaseBriefOptions
): DetectionCaseBrief {
  const { linked: deviceLinked, commonOnly } = deviceLinks(accounts, options);
  const members: DetectionCaseMember[] = accounts.map(input => ({
    userId: input.account.userId,
    role: input.role,
    gapMinutes: gapMinutes(input, accounts),
    sharesDevice: deviceLinked.has(input.account.userId),
  }));

  if (accounts.length < 2) {
    const reasons: Reasons = [
      { key: 'single_account', text: 'Only one account in this case, so there is nothing to compare' },
      ...markerReasons(accounts),
      spendReason(accounts).reason,
    ];
    return parse({ conclusion: 'needs_review', headline: 'One account; needs a look', reasons, members });
  }

  const linked = accounts.filter(input => deviceLinked.has(input.account.userId));
  const hosting = accounts.some(input => input.hostingNetwork !== false);
  const device = deviceReason(linked.length, commonOnly, sharesNetwork(accounts), hosting);
  const spend = spendReason(accounts);
  const names = nameMatch(accounts);
  const close = closeSignupReason(members);
  const context = [close, names ? { key: names, text: NAME_TEXT[names] } : null].filter(
    (reason): reason is DetectionCaseReason => reason !== null
  );

  if (linked.length >= 2) {
    const evidence = farmingEvidence(linked);
    if (evidence.farming) {
      const marker = evidence.reasons[0]?.text.toLowerCase() ?? 'farming markers';
      const action = abuseAction(linked);
      return parse({
        conclusion: 'likely_abuse',
        headline: `${plural(linked.length, 'account')} on one device; ${marker}`,
        // A name match is a same-person signal; listed under abuse it would read as evidence for it.
        reasons: [device, ...evidence.reasons, ...(close ? [close] : []), spend.reason],
        members,
        recommendedAction: action,
        excludedFromAction: actionExclusions(accounts, linked, action),
      });
    }
  }

  const markers = markerReasons(accounts);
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
