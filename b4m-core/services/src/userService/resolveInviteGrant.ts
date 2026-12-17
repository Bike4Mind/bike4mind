import {
  canonicalizeEmail,
  DEFAULT_STORAGE_LIMIT_MB,
  GRANT_PACKAGE_INBOX_CLAIMED_MESSAGE,
  grantPackageRefusalMessage,
  grantPackageUserTags,
  isGrantPackageExpired,
  type IGrantPackageDocument,
  type IGrantPackageRepository,
  type ISubscriberRepository,
  RegInviteSource,
  sanitizeLandingPath,
} from '@bike4mind/common';
import type { Logger } from '@bike4mind/observability';
import type { ResolvedRegistrationInvite } from './registrationInvite';

export interface InviteGrantAdapters {
  /** Required to resolve an invite that names a grant package; such an invite is refused without it. */
  grantPackages?: Pick<IGrantPackageRepository, 'findById' | 'isInboxClaimed'>;
  subscribers?: Pick<ISubscriberRepository, 'findByEmail'>;
  logger: Pick<Logger, 'info' | 'warn'>;
}

export interface ResolvedInviteGrant {
  /** Set when the invite cannot be redeemed (the message registerUser throws); every other field is then empty. */
  refusal: string | null;
  /** Tags the invite and its package add to the account. */
  tags: string[];
  /** The part of `tags` that came from the package alone. */
  packageTags: string[];
  grantPackage: IGrantPackageDocument | null;
  /** True for a non-legacy package: its amount is authoritative even at 0. */
  packageGrantsCredits: boolean;
  freeCredits: number;
  /** True when an operator sized this signup's grant (package, subscriber or invite credits). */
  explicitAmount: boolean;
  /** The account's storage override in MB; null keeps the default. */
  storageLimitOverride: number | null;
  /** A referral, or an invite sizing no amount: the account takes the default staged signup grant. */
  takesDefaultGrant: boolean;
  /** What the account stores as `pendingCreditGrant`; null leaves the amount to the default grant. */
  pendingCreditGrant: number | null;
  /** True when the account is created tagged so the pending grant is released once its email is proven. */
  pendingFreeCredits: boolean;
  /** One-time first landing for the account: the invite's own path, else the package's; null when neither is valid. */
  landingPath: string | null;
}

const refused = (refusal: string): ResolvedInviteGrant => ({
  refusal,
  tags: [],
  packageTags: [],
  grantPackage: null,
  packageGrantsCredits: false,
  freeCredits: 0,
  explicitAmount: false,
  storageLimitOverride: null,
  takesDefaultGrant: false,
  pendingCreditGrant: null,
  pendingFreeCredits: false,
  landingPath: null,
});

/**
 * Sizes the signup grant an already-resolved invite confers: tags, credits (non-legacy package, then
 * subscriber, then invite or legacy-package amounts), storage and whether the default grant applies.
 * Applies nothing and throws nothing for an unredeemable package; the caller decides how to refuse.
 * `email` is the signing-up address, and must be the one `resolved` was checked against.
 */
export async function resolveInviteGrant(
  { invite, isReferral }: Pick<ResolvedRegistrationInvite, 'invite' | 'isReferral'>,
  inviteCode: string,
  email: string,
  { grantPackages, subscribers, logger }: InviteGrantAdapters
): Promise<ResolvedInviteGrant> {
  const normalizedEmail = email.toLowerCase().trim();
  const inviteTags = invite.tags ?? [];
  let packageTags: string[] = [];
  let grantPackage: IGrantPackageDocument | null = null;
  // A legacy package (migrated from an invite's own amounts) keeps the pre-package rules: subscriber
  // amounts win, its own amount never claims the inbox, and a 0 amount takes the staged signup grant
  // (which claims the inbox on payout, like any default grant).
  let packageGrantsCredits = false;

  let subscriberCredits = 0;
  let subscriberStorage = DEFAULT_STORAGE_LIMIT_MB;
  let subscriberStorageFound = false;

  if (invite.email && subscribers) {
    try {
      const subscriber = await subscribers.findByEmail(invite.email);
      if (subscriber && subscriber.inviteCode === inviteCode) {
        subscriberCredits = isReferral ? 0 : subscriber.startingCredits || 0;
        // Storage sits outside the signup grant, so a referral invite keeps the subscriber's storage override.
        subscriberStorage = subscriber.startingStorage || DEFAULT_STORAGE_LIMIT_MB;
        subscriberStorageFound = true;
        logger.info(
          isReferral
            ? `Applying subscriber storage override for referral invite: ${subscriberStorage}MB storage for ${email}`
            : `Applying subscriber-specific allocations: ${subscriberCredits} credits, ${subscriberStorage}MB storage for ${email}`
        );
      }
    } catch (error) {
      logger.warn(`Could not check subscriber allocations for ${email}: ${error}`);
    }
  }

  // Referral invites carry the inviter's own grant rules, so a package id on one is ignored.
  if (invite.grantPackageId && invite.source !== RegInviteSource.referral) {
    grantPackage = grantPackages ? await grantPackages.findById(invite.grantPackageId) : null;
    if (!grantPackage) return refused('Invalid invite code');
    if (!grantPackage.active) return refused(grantPackageRefusalMessage('inactive'));
    if (isGrantPackageExpired(grantPackage)) return refused(grantPackageRefusalMessage('expired'));
    packageGrantsCredits = !grantPackage.legacy;
    // Early, readable refusal for an alias of an inbox that already took a signup grant. The
    // authoritative claim is made when the grant is released (freeCredits.ts).
    const claimEmail = canonicalizeEmail(normalizedEmail);
    if (
      packageGrantsCredits &&
      grantPackage.credits > 0 &&
      claimEmail &&
      (await grantPackages!.isInboxClaimed(claimEmail))
    ) {
      return refused(GRANT_PACKAGE_INBOX_CLAIMED_MESSAGE);
    }
    packageTags = grantPackageUserTags(grantPackage);
  }

  // A referral invitee always takes the default staged grant, so a referral code sizes no credits.
  const inviteCredits = isReferral ? 0 : (grantPackage?.legacy ? grantPackage.credits : invite.startingCredits) || 0;
  const inviteStorage = (grantPackage?.legacy ? grantPackage.storageMb : invite.startingStorage) || 0;

  // Priority: package > subscriber > invite code. A non-legacy package's amount is authoritative
  // even at 0; a legacy package stands in for the invite's own amounts.
  const explicitAmount = packageGrantsCredits || subscriberCredits > 0 || inviteCredits > 0;
  const freeCredits = packageGrantsCredits
    ? grantPackage!.credits
    : subscriberCredits > 0
      ? subscriberCredits
      : inviteCredits;

  // Priority: non-legacy package > subscriber > invite code (or legacy package) > default (1000)
  const signupStorage =
    packageGrantsCredits && grantPackage!.storageMb
      ? grantPackage!.storageMb
      : subscriberStorageFound
        ? subscriberStorage
        : inviteStorage > 0
          ? inviteStorage
          : null;

  // A referral, and an admin bulk, unlimited or pre-source code sizing no amount, take the default
  // staged grant.
  const takesDefaultGrant = isReferral || !explicitAmount;

  return {
    refusal: null,
    tags: [...new Set([...inviteTags, ...packageTags])],
    packageTags,
    grantPackage,
    packageGrantsCredits,
    freeCredits,
    explicitAmount,
    storageLimitOverride: signupStorage === DEFAULT_STORAGE_LIMIT_MB ? null : signupStorage,
    takesDefaultGrant,
    // Stored even at 0 so a package grant is never mistaken for the default open-registration one.
    pendingCreditGrant: packageGrantsCredits ? freeCredits : freeCredits > 0 && !takesDefaultGrant ? freeCredits : null,
    pendingFreeCredits: freeCredits > 0 || takesDefaultGrant,
    landingPath: sanitizeLandingPath(invite.landingPath) ?? sanitizeLandingPath(grantPackage?.landingPath),
  };
}
