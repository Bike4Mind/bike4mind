import passport from 'passport';
// TODO Bring back after we fix facebook secrets
// import { Strategy as FacebookStrategy } from 'passport-facebook';
import { AuthStrategy } from '@bike4mind/common';
import { selfServeVerifyCallback, verifyCallback } from '@server/utils/auth/verifyCallback';
import { Config } from '@bike4mind/server-utils/utils/config';
import { Request } from 'express';
import GoogleStrategy from 'passport-google-oauth20';
import {
  PassportSamlConfig,
  Profile as SamlProfile,
  Strategy as SamlStrategy,
  ValidateInResponseTo,
} from '@node-saml/passport-saml';
import { Logger } from '@bike4mind/observability';
import { githubOAuthStateStore, googleOAuthStateStore } from './passportOAuthStateStore';
import { createGitHubStrategy } from './githubStrategy';
import { registerAppleStrategy } from './appleStrategy';
import { getAppleConfig } from '@bike4mind/server-utils/auth/appleConfig';
import { samlRequestCache } from './samlRequestCache';
import { emailMatchesIdpDomain, IDP_EMAIL_DOMAIN_MISMATCH } from '@server/utils/auth/idpEmailDomain';
import { samlRelayRedirectTo } from '@server/utils/auth/signupClientId';
import { IDP_ISSUER_MISMATCH } from './samlResponseIssuer';

// The sign-in providers beside the JWT strategy (auth.ts). Only the /api/auth/[strategy] and
// /api/auth/saml routes import this, so the rest of the API never loads them or verifyCallback.

// Only register Google OAuth if properly configured
if (Config.GOOGLE_CLIENT_ID && Config.GOOGLE_CLIENT_ID !== 'not-configured') {
  passport.use(
    AuthStrategy.Google,
    new GoogleStrategy.Strategy(
      {
        clientID: Config.GOOGLE_CLIENT_ID,
        clientSecret: Config.GOOGLE_CLIENT_SECRET,
        callbackURL: process.env.APP_URL + '/api/auth/google/callback',
        store: googleOAuthStateStore,
        passReqToCallback: true,
      },
      selfServeVerifyCallback(AuthStrategy.Google)
    )
  );
} else {
  Logger.warn('[AUTH] Google OAuth disabled: GOOGLE_CLIENT_ID not configured');
}

/*
passport.use(
// TODO TURN BACK ON WHEN WE GET THESE SECRETS

new FacebookStrategy(
    {
      clientID: Config.FACEBOOK_CLIENT_ID,
      clientSecret: Config.FACEBOOK_CLIENT_SECRET,
      callbackURL: process.env.APP_URL + '/auth/facebook/callback',
      profileFields: ['email', 'displayName', 'id'],
    },
    verifyCallback('facebook')
  )
);
*/

// Only register GitHub OAuth if properly configured
if (Config.GITHUB_CLIENT_ID && Config.GITHUB_CLIENT_ID !== 'not-configured') {
  passport.use(
    AuthStrategy.Github,
    createGitHubStrategy(
      {
        clientID: Config.GITHUB_CLIENT_ID,
        clientSecret: Config.GITHUB_CLIENT_SECRET,
        callbackURL: process.env.APP_URL + '/api/auth/github/callback',
        store: githubOAuthStateStore,
        // Request the user's email. GitHub omits the email from the basic
        // profile when it is private; with this scope passport-github fetches
        // /user/emails and populates the verified primary (which only works
        // because createGitHubStrategy sends the token in a header). Without
        // it, SSO logins resolve with email=null and fall into the
        // account-create path instead of matching the existing account by email.
        scope: ['user:email'],
        passReqToCallback: true,
      },
      selfServeVerifyCallback(AuthStrategy.Github)
    )
  );
} else {
  Logger.warn('[AUTH] GitHub OAuth disabled: GITHUB_CLIENT_ID not configured');
}

// Only register Sign in with Apple if all four credentials are configured
if (!registerAppleStrategy(passport, getAppleConfig())) {
  Logger.warn('[AUTH] Sign in with Apple disabled: APPLE_* credentials not configured');
}

// Note: Okta authentication is now handled by openid-client in oktaOidcClient.ts
// with proper PKCE support. The passport-oauth2 based Okta strategy has been removed.

interface SamlAuthProvider {
  strategy: AuthStrategy.SAML;
  samlNameId?: string;
  samlSessionIndex?: string;
  samlIdentityProviderId: string;
}

// Dynamic SAML strategy setup - will be configured per request
export const setupSamlStrategy = (idp: {
  _id: string;
  /** The domain this IdP is registered for; the only addresses it may assert. */
  emailDomain: string;
  samlConfig?: {
    entryPoint: string;
    issuer: string;
    cert: string;
    callbackUrl?: string;
    decryptionPvk?: string;
    privateCert?: string;
    identifierFormat?: string;
    acceptedClockSkewMs?: number;
    attributeConsumingServiceIndex?: number;
    disableRequestedAuthnContext?: boolean;
    attributeMappings?: {
      email?: string;
      firstName?: string;
      lastName?: string;
      name?: string;
      username?: string;
    };
  };
}): string => {
  const strategyName = `saml-${idp._id}`;

  Logger.debug('Setting up SAML strategy', { idpId: idp._id });

  if (!idp.samlConfig) {
    Logger.error('SAML configuration missing for IDP', { idpId: idp._id });
    throw new Error('SAML configuration missing for IDP');
  }

  if (!idp.samlConfig.entryPoint) {
    Logger.error('Missing entryPoint in SAML config for IDP', { idpId: idp._id });
    throw new Error('SAML entryPoint is required');
  }

  if (!idp.samlConfig.issuer) {
    Logger.error('Missing issuer in SAML config for IDP', { idpId: idp._id });
    throw new Error('SAML issuer is required');
  }

  if (!idp.samlConfig.cert) {
    Logger.error('Missing cert in SAML config for IDP', { idpId: idp._id });
    throw new Error('SAML certificate is required');
  }

  Logger.debug('SAML config validation passed for IDP', {
    idpId: idp._id,
    hasEntryPoint: !!idp.samlConfig.entryPoint,
    hasIssuer: !!idp.samlConfig.issuer,
    hasCert: !!idp.samlConfig.cert,
  });

  // Clean and format the certificate
  const cleanCert = idp.samlConfig.cert.trim();

  const samlOptions: PassportSamlConfig = {
    entryPoint: idp.samlConfig.entryPoint,
    issuer: process.env.APP_URL!,
    idpIssuer: idp.samlConfig.issuer,
    idpCert: cleanCert,
    callbackUrl: idp.samlConfig.callbackUrl || `${process.env.APP_URL}/api/auth/saml/callback`,
    decryptionPvk: idp.samlConfig.decryptionPvk,
    privateKey: idp.samlConfig.privateCert,
    identifierFormat: idp.samlConfig.identifierFormat || 'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress',
    acceptedClockSkewMs: idp.samlConfig.acceptedClockSkewMs,
    attributeConsumingServiceIndex: idp.samlConfig.attributeConsumingServiceIndex?.toString(),
    disableRequestedAuthnContext: idp.samlConfig.disableRequestedAuthnContext || false,
    // wantAuthnResponseSigned / wantAssertionsSigned are deliberately left at node-saml's
    // defaults (both true) so each layer is required independently.
    //
    // Redeem each AuthnRequest id exactly once so an assertion cannot be replayed inside
    // its NotOnOrAfter window. `ifPresent` rather than `always`: an IdP-initiated response
    // legitimately carries no InResponseTo and must not be rejected outright.
    validateInResponseTo: ValidateInResponseTo.ifPresent,
    cacheProvider: samlRequestCache,
    // The verify reads the RelayState redirectTo, so a new account can record its OAuth client.
    passReqToCallback: true,
  };

  Logger.debug('Creating SAML strategy', { idpId: idp._id });

  try {
    passport.use(
      strategyName,
      new SamlStrategy(
        samlOptions,
        async (
          req: Request,
          profile: SamlProfile | null,
          done: (err: Error | null, user?: Record<string, unknown>, info?: Record<string, unknown>) => void
        ) => {
          try {
            if (!profile) {
              Logger.error('SAML profile is null');
              return done(new Error('SAML profile is null'));
            }
            // The profile is the decoded assertion: never logged, at any level.

            // node-saml checks `idpIssuer` on logout messages only, so the signed assertion's
            // Issuer is bound to this IdP here. The callback picks the IdP row before the
            // signature is checked; this is what makes that choice binding. The Issuer is the
            // IdP's public entity ID, so unlike the rest of the profile it is logged.
            // Trimmed: neither node-saml nor the admin form trims, and padding is never part of an entity ID.
            const configuredIssuer = idp.samlConfig?.issuer?.trim();
            if (!configuredIssuer || profile.issuer?.trim() !== configuredIssuer) {
              Logger.warn('[SAML] Rejecting assertion: its Issuer is not the one configured for this IDP', {
                idpId: idp._id,
                expectedIssuer: idp.samlConfig?.issuer,
                assertedIssuer: profile.issuer,
              });
              return done(null, undefined, { reason: IDP_ISSUER_MISMATCH });
            }

            // Extract user info from SAML assertion
            const attributeMappings = idp.samlConfig?.attributeMappings || {};
            const email = (profile[attributeMappings.email || 'email'] as string) || profile.nameID || '';
            const firstName =
              (profile[attributeMappings.firstName || 'firstName'] as string) ||
              (profile['http://schemas.xmlsoap.org/ws/2005/05/identity/claims/givenname'] as string) ||
              '';
            const lastName =
              (profile[attributeMappings.lastName || 'lastName'] as string) ||
              (profile['http://schemas.xmlsoap.org/ws/2005/05/identity/claims/surname'] as string) ||
              '';
            const name =
              (profile[attributeMappings.name || 'name'] as string) ||
              (profile['http://schemas.xmlsoap.org/ws/2005/05/identity/claims/name'] as string) ||
              `${firstName} ${lastName}`.trim() ||
              email;

            // Trust anchor: a signed assertion only proves the IdP said it, not that the
            // IdP is entitled to say it. Bind the asserted address to the domain this IdP
            // is registered for BEFORE any account lookup, link or session - otherwise any
            // registered IdP can name a victim in another tenant.
            //
            // Scope: this guards the asserted EMAIL only. nameID is a separate
            // attacker-controlled field, and it is the one the account lookup keys on
            // (`standardProfile.id` below), so it is bound separately - by matching the
            // stored samlIdentityProviderId in verifyCallback.ts. Both binds are needed;
            // neither covers the other's field.
            if (!emailMatchesIdpDomain(email, idp.emailDomain)) {
              Logger.warn('[SAML] Rejecting assertion: asserted email is outside the IDP registered domain', {
                idpId: idp._id,
              });
              // done(null, undefined, info) -> passport `fail(info)`, so the callback
              // handler records the refusal (with the targeted email) on AuthFailLog.
              return done(null, undefined, { email, reason: IDP_EMAIL_DOMAIN_MISMATCH });
            }

            // Create a standardized profile object.
            // SAML assertions are signed by the configured IdP and the IdP
            // attests user identity - treat the email as verified for the
            // OAuth-link safety gate in verifyCallback.
            const standardProfile = {
              id: profile.nameID || email,
              emails: [{ value: email, verified: true }],
              displayName: name,
              name: { givenName: firstName, familyName: lastName },
              provider: 'saml',
              _raw: profile,
              _json: profile,
              nameID: profile.nameID,
              sessionIndex: profile.sessionIndex,
            };

            // Create SAML-specific auth provider data
            const authProvider: SamlAuthProvider = {
              strategy: AuthStrategy.SAML,
              samlNameId: profile.nameID,
              samlSessionIndex: profile.sessionIndex,
              samlIdentityProviderId: idp._id,
            };

            // Use the same verification logic as other OAuth providers
            const samlVerifyCallback = verifyCallback(AuthStrategy.SAML);

            await samlVerifyCallback('null', 'null', standardProfile, done, authProvider, samlRelayRedirectTo(req));
          } catch (error) {
            Logger.error('Error in SAML strategy:', error);
            done(error as Error);
          }
        },
        (
          _req: Request,
          profile: SamlProfile | null,
          done: (err: Error | null, user?: Record<string, unknown>, info?: Record<string, unknown>) => void
        ) => {
          // Logout verify: the profile is assertion content, so it is never logged.
          Logger.error('SAML logout request received; no session teardown is wired up');
          done(null);
        }
      )
    );

    Logger.info('SAML strategy created', { idpId: idp._id });
    return strategyName;
  } catch (error) {
    Logger.error('Error creating SAML strategy', { idpId: idp._id, error });
    throw error;
  }
};

export default passport;
