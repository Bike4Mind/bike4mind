import {
  AuthStrategy,
  IAuthProviders,
  type INetworkMeta,
  newSignupGrant,
  PENDING_FREE_CREDITS_TAG,
  resolveUserStorageLimit,
  sanitizeLandingPath,
} from '@bike4mind/common';
import {
  User,
  adminSettingsRepository,
  authSessionRepository,
  grantPackageRepository,
  subscriberRepository,
  realtimeConnectionRepository,
  registrationInviteRepository,
  type IUserObject,
} from '@bike4mind/database';
import { Logger } from '@bike4mind/observability';
import { authSessionService, userService } from '@bike4mind/services';
import { escapeRegex } from '@bike4mind/utils/escapeRegex';
import omit from 'lodash/omit';
import { requireNonSystemUser } from '@server/auth/requireNonSystemUser';
import { type NetworkRequest, readNetworkMeta } from '@server/auth/networkMeta';
import { isSignupNetworkOverLimit } from '@bike4mind/server-utils/auth/signupNetworkLimits';
import { signupProtection } from '@bike4mind/server-utils/auth/signupProtection';
import { isTorExit } from '@bike4mind/server-utils/security/torExit';
import { applyEmailVerifiedGrants, releaseVerifiedPendingFreeCredits } from '@server/auth/emailVerifiedGrants';
import { wasTurnstileVerified } from '@server/auth/signupChallenge';
import { readOAuthInviteCode, readOAuthRedirectTo } from '@server/auth/passportOAuthStateStore';
import { isDuplicateKeyError } from '@bike4mind/server-utils/utils/isDuplicateKeyError';
import { emitEmailVerifiedFunnelEvents } from '@server/analytics/funnel';
import { BadRequestError, ForbiddenError } from '@bike4mind/server-utils/utils/errors';
import { isProviderEmailVerified, selectProviderEmail, decideAutoLink, applyAccountLink } from './oauthAccountLink';
import { createUniqueOAuthUser, deriveOAuthUsername } from './createOAuthUser';
import { OAuthFailureReason } from '@bike4mind/server-utils/utils/auth/oauthFailureReason';
import { isOpenRegistrationAllowed } from './openRegistration';
import { isPartnerDomainSignupAllowed } from './partnerSignupBypass';
import { applyOAuthSignupDomainGrant } from './oauthSignupGrants';
import { sealProviderTokens } from './providerTokensAtRest';
import { resolveSignupClientId } from './signupClientId';

/**
 * Strategies where anyone on the internet can present an identity, so a first login
 * is a self-serve signup and must obey the invite-only switch. SAML and Okta are
 * absent on purpose: an admin had to register that IdP for the domain first, which is
 * the authorization - gating them would break enterprise onboarding on instances that
 * are invite-only for the public.
 */
const SELF_SERVE_STRATEGIES: ReadonlySet<AuthStrategy> = new Set([
  AuthStrategy.Google,
  AuthStrategy.Github,
  AuthStrategy.Apple,
]);

/** The user `done` hands the callback endpoints, with the transient flags this module sets (never persisted). */
export type OAuthUser = IUserObject & {
  isNewUser?: boolean;
  isNewOAuthLink?: boolean;
  signupCreditsGranted?: number;
};

type ResolvedOAuthInvite = NonNullable<Awaited<ReturnType<typeof userService.resolveRegistrationInvite>>>;
type PreparedOAuthInvite = {
  resolved: ResolvedOAuthInvite;
  claim: NonNullable<Awaited<ReturnType<typeof userService.claimRegistrationInvite>>>;
  /** Null for a referral invite, whose invitee takes the default signup grant. */
  grant: userService.ResolvedInviteGrant | null;
};

/** An invite redeemable by this OAuth signup: a referral, or any invite bound to the verified email. */
const isRedeemableOnOAuth = (resolved: ResolvedOAuthInvite) => resolved.isReferral || Boolean(resolved.invite.email);

/**
 * The invite an OAuth signup carried, checked with the same expiry, single-use and email-binding
 * rules as registerUser. Any other outcome (bad code, read error) is no invite: a code typed alongside
 * a social login must never fail the login.
 */
async function resolveOAuthInvite(code: string, verifiedEmail: string): Promise<ResolvedOAuthInvite | null> {
  try {
    return await userService.resolveRegistrationInvite(
      code,
      verifiedEmail.toLowerCase().trim(),
      registrationInviteRepository
    );
  } catch (e) {
    // BadRequestError messages are fixed strings with no user data.
    const reason = e instanceof BadRequestError ? e.message : 'preparation failed';
    Logger.globalInstance.info(`[oauth signup] invite code ignored: ${reason}`);
    return null;
  }
}

/**
 * Sizes the grant (an email-bound invite) and claims the code, in that order, so a refused invite
 * is never left claimed. Null signs up uninvited.
 */
async function prepareOAuthInvite(
  resolved: ResolvedOAuthInvite,
  inviteCode: string,
  verifiedEmail: string
): Promise<PreparedOAuthInvite | null> {
  try {
    if (!isRedeemableOnOAuth(resolved)) {
      Logger.globalInstance.info('[oauth signup] invite code ignored: not a referral or email-bound invite');
      return null;
    }
    const grant = resolved.isReferral
      ? null
      : await userService.resolveInviteGrant(resolved, inviteCode.trim(), verifiedEmail, {
          grantPackages: grantPackageRepository,
          subscribers: subscriberRepository,
          logger: Logger.globalInstance,
        });
    if (grant?.refusal) {
      Logger.globalInstance.info(`[oauth signup] invite code ignored: ${grant.refusal}`);
      return null;
    }
    // No transaction: a crash before the account is created strands the claim (code used, no usedbyId).
    // An admin reopens a stranded claim by setting the invite back to open (/api/reg-invites/update).
    const claim = await userService.claimRegistrationInvite(resolved, registrationInviteRepository);
    if (!claim) {
      Logger.globalInstance.warn('[oauth signup] invite already redeemed; signing up uninvited');
      return null;
    }
    return { resolved, claim, grant };
  } catch (e) {
    Logger.globalInstance.error('[oauth signup] invite preparation failed; signing up uninvited', { error: e });
    return null;
  }
}

/** Gives a package invitee whose package refused the redemption the default signup grant, as a no-code signup gets. */
async function fallBackToDefaultSignupGrant(
  user: { _id: unknown; tags?: string[] | null },
  { grant, resolved }: PreparedOAuthInvite
): Promise<void> {
  const inviteTags = new Set(resolved.invite.tags ?? []);
  const packageOnlyTags = new Set((grant?.packageTags ?? []).filter(tag => !inviteTags.has(tag)));
  const tags = [...new Set([...(user.tags ?? []).filter(tag => !packageOnlyTags.has(tag)), PENDING_FREE_CREDITS_TAG])];
  const signupGrant = await newSignupGrant(adminSettingsRepository);
  const storageLimit = resolveUserStorageLimit({ storageLimitOverride: null }).limitMb;
  // A landing that came only from the package is dropped with the package; the invite's own survives.
  const firstLandingPath = sanitizeLandingPath(resolved.invite.landingPath);
  await User.updateOne(
    { _id: user._id },
    {
      $set: {
        signupGrant,
        tags,
        storageLimitOverride: null,
        storageLimit,
        ...(firstLandingPath ? { firstLandingPath } : {}),
      },
      $unset: { grantPackageId: 1, pendingCreditGrant: 1, ...(firstLandingPath ? {} : { firstLandingPath: 1 }) },
    },
    { runValidators: true }
  );
  // The credit release below reads these from the in-memory user, not the row.
  Object.assign(user, {
    signupGrant,
    tags,
    storageLimitOverride: null,
    storageLimit,
    pendingCreditGrant: null,
    grantPackageId: undefined,
    firstLandingPath: firstLandingPath ?? undefined,
  });
}

/**
 * Counts the package redemption and closes the invite once the account exists. Runs before the credit
 * release, which pays from the user's pending grant. A package that refuses (cap reached) leaves the
 * account on the default grant; a failure to count it does the same and still closes the code.
 */
async function settleOAuthInvite(
  user: Parameters<typeof fallBackToDefaultSignupGrant>[0],
  newUserId: string,
  invite: PreparedOAuthInvite
): Promise<void> {
  const { resolved, grant } = invite;
  if (grant?.grantPackage) {
    let refused = false;
    try {
      const reservation = await grantPackageRepository.reserveRedemption(grant.grantPackage.id, newUserId);
      if (reservation.outcome === 'refused') {
        // A cap refusal limits the grant, not entry: the invitee keeps the account even on an invite-only instance.
        Logger.globalInstance.info(
          `[oauth signup] grant package refused the redemption (${reservation.reason}); default signup grant applies`
        );
        refused = true;
      }
    } catch (e) {
      Logger.globalInstance.error('[oauth signup] grant package redemption failed; default signup grant applies', {
        error: e,
      });
      refused = true;
    }
    if (refused) await fallBackToDefaultSignupGrant(user, invite);
  }
  try {
    await userService.redeemRegistrationInvite(resolved, newUserId, registrationInviteRepository);
  } catch (e) {
    // The code is already closed by the claim; this only loses its usedbyId/history entry.
    Logger.globalInstance.error('[oauth signup] invite redeem failed', { error: e });
  }
}

// Core authentication logic shared by all strategies
const authenticateUser = async (
  strategy: AuthStrategy,
  accessToken: string,
  refreshToken: string,
  profile: any,
  done: any,
  authProvider?: Partial<IAuthProviders>,
  signupNetwork?: INetworkMeta,
  challengeVerified?: true | null,
  inviteCode?: string | null,
  // The flow's post-login redirectTo; a new account records the OAuth client it names.
  signupRedirectTo?: unknown
) => {
  const selectedEmail = selectProviderEmail(profile)?.value;
  const email = typeof selectedEmail === 'string' ? selectedEmail : null;
  const username = profile?.username ?? profile?.preferred_username ?? null;
  const id = profile?.id ?? profile?.sub ?? null;
  // SAML identity is (nameID, samlIdentityProviderId), never nameID alone: a nameID is
  // unique within one IdP but nothing stops two IdPs minting the same one, and for SAML
  // `id` above IS the nameID. Without this discriminator any registered IdP can assert a
  // nameID belonging to another IdP's tenant and match that tenant's user on stage 1 -
  // the domain bind in server/auth/passportProviders.ts guards the asserted *email*, which a stage-1
  // hit never consults. Mirrors the oktaIdentityProviderId comparison in
  // pages/api/auth/okta/callback.ts; null for strategies that have no per-IdP notion
  // (Google, GitHub), where it adds no constraint.
  const samlIdpId = authProvider?.samlIdentityProviderId ?? null;
  const idpScope = samlIdpId ? { samlIdentityProviderId: samlIdpId } : {};

  try {
    // Stage 1: match by immutable (strategy, providerId).
    // Guard: only when id is truthy - $elemMatch with id:null would match other
    // users' legacy null-id rows and introduce a new null-collision takeover.
    let user = id ? await User.findOne({ authProviders: { $elemMatch: { strategy, id, ...idpScope } } }) : null;

    // Stage 2: fallback to mutable email/username only when stage 1 missed.
    // The Missing Identifier guard lives here (between stages) because a stage-1
    // hit needs no email/username. Also, User.findOne({ $or: [] }) throws, so
    // we must not build stage-2 unless at least one condition is present.
    if (!user) {
      if (!email && !username) {
        done('Missing Identifier');
        return;
      }
      const conditions: { [field: string]: { $regex: string; $options: string } }[] = [];
      if (email) conditions.push({ email: { $regex: `^${escapeRegex(email)}$`, $options: 'i' } });
      if (username) conditions.push({ username: { $regex: `^${escapeRegex(username)}$`, $options: 'i' } });
      user = await User.findOne({ $or: conditions });
    }

    // A strategy that seals its own tokens (Apple) passes them in authProvider, which wins.
    const oauthCredentials = {
      id,
      strategy,
      ...sealProviderTokens(accessToken, refreshToken),
      ...(authProvider ?? {}),
    };

    if (user) {
      requireNonSystemUser(user);
      const authProviders = user.authProviders || [];
      const existingProviderIndex = authProviders.findIndex(
        provider => provider.strategy === oauthCredentials.strategy
      );

      const isNewProvider = existingProviderIndex === -1;

      // Security gate: auto-linking a NEW provider - or replacing an
      // existing entry with a DIFFERENT provider identity (sub/id) - to an
      // existing local account is a federated-identity account-takeover vector
      // unless both sides of the email assertion are verified. Token refresh
      // for the SAME provider identity is exempt - that binding was already
      // made previously.
      //
      // `incomingId` truthiness guard: legacy authProvider rows may carry
      // `id: null` (the schema doesn't validate the field); without the guard
      // a `null === null` strict-equality bypass would trip the gate. Refresh
      // is only safe when we can actually point at a non-empty stored sub.
      const incomingId = oauthCredentials.id;
      // NOTE: existingProviderIndex is the FIRST entry for this strategy. If an
      // account ever holds multiple entries for one strategy with different ids,
      // a stage-1 hit on a later entry could be mis-evaluated here. Duplicates
      // are now collapsed on write (applyAccountLink) and on save (UserModel
      // pre-save guard), so such rows self-heal on the next login.
      // The samlIdpId clause is the refresh-exemption half of the same (nameID, IdP)
      // identity above: without it a cross-IdP nameID collision that reached this point
      // would be treated as "the same identity we already linked" and skip the gate
      // entirely. Vacuous for strategies with no per-IdP discriminator.
      const existingSameIdentity =
        existingProviderIndex !== -1 &&
        !!incomingId &&
        authProviders[existingProviderIndex].id === incomingId &&
        (!samlIdpId || authProviders[existingProviderIndex].samlIdentityProviderId === samlIdpId);

      let promoteEmailVerified = false;
      if (!existingSameIdentity) {
        // Shared account-takeover gate (see decideAutoLink). This path feeds it the
        // passport email-array shape via isProviderEmailVerified(); okta/callback.ts
        // feeds the OIDC boolean. Both consume one decision so the two paths can't drift.
        const decision = decideAutoLink({
          providerEmailVerified: isProviderEmailVerified(profile),
          providerEmail: email,
          localEmail: user.email ?? null,
          localEmailVerified: user.emailVerified === true,
          hasUsablePassword: !!user.hasUsablePassword,
        });
        if (decision.action === 'refuse') {
          // Propagate the targeted email so [strategy]/callback.ts can write
          // it onto the auth-fail log row for forensic review during attacks.
          done(decision.reason, undefined, email ? { email } : undefined);
          return;
        }
        promoteEmailVerified = decision.action === 'promote-and-link';
      }

      // Shared account-link write (see applyAccountLink): the tokenVersion bump on
      // a new link and the emailVerified promotion stay in lockstep with
      // okta/callback.ts. Mutates authProviders in place, so it must run BEFORE the
      // omit(user) below for linkedUser to observe the linked provider.
      const { update, reflect } = applyAccountLink({
        authProviders,
        oauthCredentials,
        isNewProvider,
        promoteEmailVerified,
        currentTokenVersion: user.tokenVersion,
      });
      await User.updateOne({ _id: user._id }, update);
      // Promotion is this account's email verification, so its grants are applied here: once
      // emailVerified is set, OTC login no longer releases them and Resend is refused. Promotion
      // implies the provider email matched the local one, so `email` is set; the check narrows it.
      if (promoteEmailVerified && email) {
        const grants = await applyEmailVerifiedGrants({
          user: { id: String(user._id), tags: user.tags, pendingCreditGrant: user.pendingCreditGrant },
          verifiedEmail: email,
          trigger: 'oauth-link-verification',
          releaseReason: 'OAuth account link (email verified)',
          logger: Logger.globalInstance,
        });
        await emitEmailVerifiedFunnelEvents({
          user,
          method: strategy,
          creditsGranted: grants.creditsGranted + grants.subscriptionCreditsGranted,
        });
      }

      // Invariant: a tokenVersion bump must also revoke AuthSessions, or an opaque refresh token
      // (which carries no tokenVersion and is never checked against it) would rotate straight into a
      // fresh access token stamped with the NEW version, defeating the "link a new provider revokes
      // other sessions" security bump. applyAccountLink only bumps tokenVersion on a new-provider
      // link, so gate the revoke on the same condition. Safe to revoke ALL here: the session for THIS
      // login is minted later, in the callback handler, so it is created fresh and unaffected.
      if (isNewProvider) {
        await authSessionService.revokeAllUserSessions(
          String(user._id),
          {},
          { db: { authSessions: authSessionRepository, realtimeConnections: realtimeConnectionRepository } }
        );
      }

      const linkedUser = omit(user, ['password']) as typeof user & {
        tokenVersion?: number;
        isNewOAuthLink?: boolean;
        emailVerified?: boolean;
        emailVerifiedAt?: Date;
      };
      // Reflect the persisted tokenVersion/emailVerified onto the returned user so
      // the token minted for this login matches what was just written.
      Object.assign(linkedUser, reflect);
      // Transient flag (not persisted) so the callback endpoint can distinguish
      // a genuine new account-link from a routine re-login and audit accordingly.
      linkedUser.isNewOAuthLink = isNewProvider;
      done(null, linkedUser);
    } else {
      // Invite gate. `registerUser` refuses a code-less signup on an invite-only
      // instance, but this path creates accounts with User.create and never reaches it,
      // so a closed instance still accepted any Google/GitHub first login.
      //
      // Enterprise SSO is deliberately exempt (see SELF_SERVE_STRATEGIES): registering
      // the IdP is itself the admin's authorization for that domain's users.
      //
      // A provider-verified email on an enabled partner-domain rule may still register
      // (the same bypass the OTC path applies, via the shared helper).
      //
      // An invite bound to the provider-verified email also opens the gate: the binding is the
      // proof the code was issued to this inbox. A bare code, a referral and a mismatch do not.
      const emailForNewAccount = isProviderEmailVerified(profile) ? email : null;
      const pendingFreeCredits = SELF_SERVE_STRATEGIES.has(strategy);
      const resolvedInvite =
        inviteCode && pendingFreeCredits && emailForNewAccount
          ? await resolveOAuthInvite(inviteCode, emailForNewAccount)
          : null;
      const inviteOpensGate = Boolean(resolvedInvite && !resolvedInvite.isReferral && resolvedInvite.invite.email);
      let gateNeedsInvite = false;
      if (
        SELF_SERVE_STRATEGIES.has(strategy) &&
        !(await isOpenRegistrationAllowed()) &&
        !(await isPartnerDomainSignupAllowed(email, isProviderEmailVerified(profile)))
      ) {
        if (!inviteOpensGate) {
          done(null, undefined, { code: 'registration_closed' });
          return;
        }
        gateNeedsInvite = true;
      }
      // The same email rules registerUser applies to an email sign-up. A failed list read throws to
      // the catch below, so the gate fails closed as it does there.
      if (SELF_SERVE_STRATEGIES.has(strategy)) {
        if (!email || !isProviderEmailVerified(profile)) {
          done(null, undefined, { code: 'signup_email_unverified' });
          return;
        }
        const normalizedEmail = email.toLowerCase().trim();
        if (
          await userService.shouldBlockDisposableEmail(normalizedEmail, {
            adminSettings: adminSettingsRepository,
            signupProtection,
          })
        ) {
          done(null, undefined, { code: 'signup_email_blocked', email: normalizedEmail });
          return;
        }
      }
      // Only Google/GitHub pass a network (selfServeVerifyCallback), matching the invite gate's scope;
      // a partner-domain rule is an admin's authorization and skips the caps, as on the OTC path.
      if (
        signupNetwork &&
        !(await isPartnerDomainSignupAllowed(email, isProviderEmailVerified(profile))) &&
        (await isSignupNetworkOverLimit(signupNetwork, Logger.globalInstance))
      ) {
        done(null, undefined, { code: 'signup_limited' });
        return;
      }

      const name = profile?.displayName ?? profile?.name ?? username ?? '';
      // Gate the provider-asserted email out of a brand-new account's login
      // identity unless the provider marked it verified. An unverified email
      // persisted here becomes a Stage-2 match key (the email $or above) that a
      // later verified sign-in for the same address would auto-link into (see
      // decideAutoLink), handing this account to whoever created it. SAML's
      // wrapper synthesizes verified:true, so IdP-attested logins still persist
      // their email; sibling OAuth create paths must apply the same gate.
      const baseUsername = deriveOAuthUsername(username, name, emailForNewAccount);
      // The provider-verified email is the proof of ownership registerViaOTC gets from the code,
      // so a self-serve account is created tagged and the flat grant released right away; a
      // failed release leaves the tag for the backfill script. Okta/SAML get no flat grant.
      // Self-serve only, where the email was just required to be provider-verified, so the binding holds.
      const preparedInvite =
        resolvedInvite && emailForNewAccount && inviteCode
          ? await prepareOAuthInvite(resolvedInvite, inviteCode, emailForNewAccount)
          : null;
      if (gateNeedsInvite && !preparedInvite) {
        // The invite was the only thing admitting this signup, so losing it must not admit it uninvited.
        done(null, undefined, { code: 'registration_closed' });
        return;
      }
      const referralInvite =
        preparedInvite && !preparedInvite.grant
          ? {
              inviteId: preparedInvite.resolved.invite.id,
              inviterId: preparedInvite.resolved.invite.userId ?? null,
            }
          : undefined;
      const inviteGrant = preparedInvite?.grant
        ? {
            tags: preparedInvite.grant.tags,
            storageLimitOverride: preparedInvite.grant.storageLimitOverride,
            pendingCreditGrant: preparedInvite.grant.pendingCreditGrant,
            grantPackageId: preparedInvite.grant.packageGrantsCredits
              ? (preparedInvite.grant.grantPackage?.id ?? null)
              : null,
            takesDefaultGrant: preparedInvite.grant.takesDefaultGrant,
            pendingFreeCredits: preparedInvite.grant.pendingFreeCredits,
            landingPath: preparedInvite.grant.landingPath,
          }
        : undefined;
      const signupClientId = await resolveSignupClientId(signupRedirectTo);
      try {
        user = await createUniqueOAuthUser({
          name,
          baseUsername,
          email: emailForNewAccount,
          oauthCredentials,
          pendingFreeCredits,
          ...(signupNetwork
            ? {
                signupMeta: {
                  ...signupNetwork,
                  capturedAt: new Date(),
                  challengeVerified,
                  isTorExit: await isTorExit(signupNetwork.ip),
                },
              }
            : {}),
          ...(referralInvite ? { referralInvite } : {}),
          ...(inviteGrant ? { inviteGrant } : {}),
          signupClientId,
        });
      } catch (e) {
        await preparedInvite?.claim.release().catch(() => {
          Logger.globalInstance.warn('[oauth signup] invite claim release failed; the code may remain claimed');
        });
        throw e;
      }
      const newUserId = String(user._id);
      if (preparedInvite) await settleOAuthInvite(user, newUserId, preparedInvite);
      let creditsGranted = 0;
      if (pendingFreeCredits) {
        const release = await releaseVerifiedPendingFreeCredits(
          { id: newUserId, tags: user.tags, pendingCreditGrant: user.pendingCreditGrant },
          'OAuth signup (provider-verified email)',
          Logger.globalInstance,
          signupNetwork
        );
        creditsGranted += release.creditsGranted;
      }
      // These accounts never reach /api/email/verify, so the domain grant runs here for every strategy.
      if (emailForNewAccount) {
        const domainGrant = await applyOAuthSignupDomainGrant(newUserId, emailForNewAccount);
        creditsGranted += domainGrant.creditsGranted + domainGrant.subscriptionCreditsGranted;
      }
      // Transient flag (not persisted), mirroring isNewOAuthLink above: lets
      // the callback endpoint log the registration and forward a one-shot
      // signup signal to the client for ad-conversion tracking.
      const createdUser = omit(user, ['password']) as typeof user & {
        isNewUser?: boolean;
        signupCreditsGranted?: number;
      };
      createdUser.isNewUser = true;
      createdUser.signupCreditsGranted = creditsGranted;
      done(null, createdUser);
    }
  } catch (e) {
    // Never swallow silently. The bare `done(null)` here destroyed the
    // exception before it could reach [strategy]/callback.ts, surfacing every
    // failure (duplicate-key writes, system-user rejection, DB errors) as an
    // opaque "OAuth user not returned" with no reason. Log the real error and
    // attach a canonical, data-free `code` the callback can safely record -
    // the raw `message` rides along only for the callback's console.error
    // (CloudWatch), never for the audit reason or redirect.
    Logger.globalInstance.error('[verifyCallback] authenticateUser threw', { error: e });
    const code: OAuthFailureReason = isDuplicateKeyError(e)
      ? 'duplicate_account'
      : e instanceof ForbiddenError
        ? 'forbidden_system_user'
        : 'internal';
    done(null, undefined, {
      code,
      message: e instanceof Error ? e.message : 'Internal error during authentication',
    });
  }
};

// OAuth callback wrapper - handles different signature variations
export const verifyCallback = (strategy: AuthStrategy) => {
  return async (accessToken: string, refreshToken: string, ...rest: any[]) => {
    // Different OAuth providers call with different signatures:
    // - Standard (GitHub): (accessToken, refreshToken, profile, done)
    // - With params (Google): (accessToken, refreshToken, params, profile, done)
    // - With custom data (SAML): (accessToken, refreshToken, profile, done, authProvider, signupRedirectTo)

    if (rest.length === 2) {
      // Standard: (profile, done)
      return authenticateUser(strategy, accessToken, refreshToken, rest[0], rest[1]);
    } else if (rest.length === 3 && typeof rest[2] === 'function') {
      // With params: (params, profile, done)
      return authenticateUser(strategy, accessToken, refreshToken, rest[1], rest[2]);
    } else {
      // With custom data: (profile, done, authProvider, signupRedirectTo)
      return authenticateUser(
        strategy,
        accessToken,
        refreshToken,
        rest[0],
        rest[1],
        rest[2],
        undefined,
        undefined,
        undefined,
        rest[3]
      );
    }
  };
};

/**
 * Google/GitHub verify, registered with `passReqToCallback: true` so a first login can be checked
 * against its network. The declared arity (5) is what makes passport-oauth2 call it as
 * (req, accessToken, refreshToken, profile, done); do not add or drop parameters.
 */
export const selfServeVerifyCallback =
  (strategy: AuthStrategy) =>
  // any: passport's untyped verify callback, as in verifyCallback above
  (req: NetworkRequest, accessToken: string, refreshToken: string, profile: unknown, done: any) =>
    authenticateUser(
      strategy,
      accessToken,
      refreshToken,
      profile,
      done,
      undefined,
      readNetworkMeta(req),
      wasTurnstileVerified(req),
      readOAuthInviteCode(req),
      readOAuthRedirectTo(req)
    );

/**
 * Self-serve login for a strategy that builds its own profile (Apple derives it from the id_token, not
 * a userinfo call), with the same network and challenge gating as selfServeVerifyCallback.
 */
export const authenticateSelfServeProfile = (
  strategy: AuthStrategy,
  req: NetworkRequest,
  accessToken: string,
  refreshToken: string,
  profile: unknown,
  // any: passport's untyped verify callback, as in verifyCallback above
  done: any,
  authProvider?: Partial<IAuthProviders>
) =>
  authenticateUser(
    strategy,
    accessToken,
    refreshToken,
    profile,
    done,
    authProvider,
    readNetworkMeta(req),
    wasTurnstileVerified(req),
    readOAuthInviteCode(req),
    readOAuthRedirectTo(req)
  );
