import { Resource } from 'sst';
import { Logger } from '@bike4mind/observability';
import { isUnconfiguredSecret, requireConfiguredSecret } from '@bike4mind/common';

/**
 * Safe read for a manifest-optional secret (see b4m-core/resource manifest.ts
 * "optional" entries). On the real SST runtime, accessing an unlinked/
 * unprovisioned `Resource.*` property throws in the getter itself - `?.`
 * cannot guard that, since the throw happens before `?.` ever runs. Config is
 * built eagerly at module scope and imported by nearly every server route, so
 * one un-provisioned optional secret would otherwise 500 every route on any
 * stage where it isn't linked. Every stage deployed from this repo's own
 * infra/secrets.ts + infra/web.ts links all of these today (each has a
 * default value), so this is forward-looking hardening rather than a fix for
 * a currently-reachable failure - it guards a self-host fork or a future
 * premium-cutover phase that stops declaring one of these secrets. Mirrors
 * the self-host shim's behavior (undefined instead of throwing) on the real
 * SST runtime too. Warns once per unlinked field so a stage that actually
 * hits this path is still diagnosable in logs, not just "the feature quietly
 * doesn't work."
 */
function readOptionalSecret(name: string, read: () => string | undefined): string | undefined {
  try {
    return read();
  } catch {
    Logger.warn(
      `[config] ${name} is not linked/provisioned on this stage - degrading to undefined instead of throwing.`
    );
    return undefined;
  }
}

function unlessUnconfigured(value: string | undefined): string | undefined {
  return isUnconfiguredSecret(value) ? undefined : value;
}

const Config = {
  // Hard-required core secrets (see manifest.ts), never degraded. The two signing secrets are read
  // on use, so a stage still on a placeholder fails every sign/verify instead of signing with it.
  MONGODB_URI: Resource.MONGODB_URI.value,
  get SESSION_SECRET(): string {
    return requireConfiguredSecret('SESSION_SECRET', Resource.SESSION_SECRET.value);
  },
  get JWT_SECRET(): string {
    return requireConfiguredSecret('JWT_SECRET', Resource.JWT_SECRET.value);
  },
  // These are manifest-optional (self-host env-var fallback) but every real deployed
  // stage has always had them linked with a default, so callers assume `string` and
  // are out of scope for the premium-overlay eager-read fix below - left untouched.
  SLACK_WEBHOOK_URL: Resource.SLACK_WEBHOOK_URL.value,
  SLACK_FEEDBACK_DESTINATIONS: readOptionalSecret(
    'SLACK_FEEDBACK_DESTINATIONS',
    () => Resource.SLACK_FEEDBACK_DESTINATIONS.value
  ),
  SLACK_ERROR_REPORTING_WEBHOOK_URL: Resource.SLACK_ERROR_REPORTING_WEBHOOK_URL.value,
  GOOGLE_CLIENT_ID: Resource.GOOGLE_CLIENT_ID.value,
  GOOGLE_CLIENT_SECRET: Resource.GOOGLE_CLIENT_SECRET.value,
  GITHUB_CLIENT_ID: Resource.GITHUB_CLIENT_ID.value,
  GITHUB_CLIENT_SECRET: Resource.GITHUB_CLIENT_SECRET.value,
  // Sign in with Apple; optional so a stage without it simply does not register the strategy.
  APPLE_CLIENT_ID: readOptionalSecret('APPLE_CLIENT_ID', () => Resource.APPLE_CLIENT_ID.value),
  APPLE_TEAM_ID: readOptionalSecret('APPLE_TEAM_ID', () => Resource.APPLE_TEAM_ID.value),
  APPLE_KEY_ID: readOptionalSecret('APPLE_KEY_ID', () => Resource.APPLE_KEY_ID.value),
  APPLE_PRIVATE_KEY: readOptionalSecret('APPLE_PRIVATE_KEY', () => Resource.APPLE_PRIVATE_KEY.value),
  // Read-only data-lake GitHub App; resolved (and 'not-configured' rejected) by getGitHubLakeAppConfig.
  GITHUB_LAKE_APP_CLIENT_ID: readOptionalSecret(
    'GITHUB_LAKE_APP_CLIENT_ID',
    () => Resource.GITHUB_LAKE_APP_CLIENT_ID.value
  ),
  GITHUB_LAKE_APP_CLIENT_SECRET: readOptionalSecret(
    'GITHUB_LAKE_APP_CLIENT_SECRET',
    () => Resource.GITHUB_LAKE_APP_CLIENT_SECRET.value
  ),
  GITHUB_LAKE_APP_ID: readOptionalSecret('GITHUB_LAKE_APP_ID', () => Resource.GITHUB_LAKE_APP_ID.value),
  GITHUB_LAKE_APP_PRIVATE_KEY: readOptionalSecret(
    'GITHUB_LAKE_APP_PRIVATE_KEY',
    () => Resource.GITHUB_LAKE_APP_PRIVATE_KEY.value
  ),
  GITHUB_LAKE_APP_SLUG: readOptionalSecret('GITHUB_LAKE_APP_SLUG', () => Resource.GITHUB_LAKE_APP_SLUG.value),
  GITHUB_LAKE_APP_WEBHOOK_SECRET: readOptionalSecret(
    'GITHUB_LAKE_APP_WEBHOOK_SECRET',
    () => Resource.GITHUB_LAKE_APP_WEBHOOK_SECRET.value
  ),
  // APNs push delivery; resolved (and 'not-configured' rejected) by readApnsCredentials in ./pushDelivery.
  APNS_KEY_ID: readOptionalSecret('APNS_KEY_ID', () => Resource.APNS_KEY_ID.value),
  APNS_TEAM_ID: readOptionalSecret('APNS_TEAM_ID', () => Resource.APNS_TEAM_ID.value),
  APNS_KEY: readOptionalSecret('APNS_KEY', () => Resource.APNS_KEY.value),
  APNS_TOPIC: readOptionalSecret('APNS_TOPIC', () => Resource.APNS_TOPIC.value),
  // FCM (Android push) service account JSON; resolved by readFcmConfig in ./pushDelivery.
  FCM_SERVICE_ACCOUNT: readOptionalSecret('FCM_SERVICE_ACCOUNT', () => Resource.FCM_SERVICE_ACCOUNT.value),
  STRIPE_WEBHOOK_SECRET: Resource.STRIPE_WEBHOOK_SECRET.value,
  STRIPE_SECRET_KEY: Resource.STRIPE_SECRET_KEY.value,
  STRIPE_PUBLISHABLE_KEY: Resource.STRIPE_PUBLISHABLE_KEY.value,
  SUPPORT_EMAIL: Resource.SUPPORT_EMAIL.value,
  MAIL_FROM: Resource.MAIL_FROM.value,
  MAIL_HOST: Resource.MAIL_HOST.value,
  MAIL_PORT: Resource.MAIL_PORT.value,
  MAIL_USERNAME: Resource.MAIL_USERNAME.value,
  MAIL_PASSWORD: Resource.MAIL_PASSWORD.value,
  // Read only to drain in-flight batches (batchAnthropicKeys); platform completions use the admin-setting key.
  ANTHROPIC_API_KEY: readOptionalSecret('ANTHROPIC_API_KEY', () => Resource.ANTHROPIC_API_KEY.value),
  ANTHROPIC_ADMIN_API_KEY: readOptionalSecret('ANTHROPIC_ADMIN_API_KEY', () => Resource.ANTHROPIC_ADMIN_API_KEY.value),
  TURNSTILE_SECRET_KEY: readOptionalSecret('TURNSTILE_SECRET_KEY', () => Resource.TURNSTILE_SECRET_KEY.value),
  OPENAI_ADMIN_API_KEY: readOptionalSecret('OPENAI_ADMIN_API_KEY', () => Resource.OPENAI_ADMIN_API_KEY.value),
  GEMINI_API_KEY: Resource.GEMINI_API_KEY.value,
  OKTA_AUDIENCE: Resource.OKTA_AUDIENCE.value,
  OKTA_CLIENT_ID: Resource.OKTA_CLIENT_ID.value,
  OKTA_CLIENT_SECRET: Resource.OKTA_CLIENT_SECRET.value,
  OKTA_USE_ORG_AUTH_SERVER: Resource.OKTA_USE_ORG_AUTH_SERVER.value,
  // Secret encryption key for encrypting secrets stored in database (AES-256-GCM).
  // NOTE: manifest.ts marks this hard-required (unlike the other entries below);
  // left as pre-existing `?.` behavior here rather than reconciled, since changing
  // encryption-key requiredness is out of scope for this change.
  // A placeholder reads as unset, so callers take their existing "not configured" path.
  SECRET_ENCRYPTION_KEY: unlessUnconfigured(Resource.SECRET_ENCRYPTION_KEY?.value),
  // RSA private key for OIDC ID token signing (RS256). Base64-encoded PEM.
  // If not set, an ephemeral key is generated at startup (dev only).
  OAUTH_RSA_PRIVATE_KEY: readOptionalSecret('OAUTH_RSA_PRIVATE_KEY', () => Resource.OAUTH_RSA_PRIVATE_KEY.value),
  // P-256 PEM signing relay tickets; parsed and validated in apps/client/server/remoteHosts/issueRelayTicket.ts.
  RELAY_TICKET_SIGNING_KEY: unlessUnconfigured(
    readOptionalSecret('RELAY_TICKET_SIGNING_KEY', () => Resource.RELAY_TICKET_SIGNING_KEY.value)
  ),
  SECRET_ENCRYPTION_KEY_PREVIOUS: readOptionalSecret(
    'SECRET_ENCRYPTION_KEY_PREVIOUS',
    () => Resource.SECRET_ENCRYPTION_KEY_PREVIOUS.value
  ),
  // Overwatch analytics integration
  OVERWATCH_INGEST_ENABLED: readOptionalSecret(
    'OVERWATCH_INGEST_ENABLED',
    () => Resource.OVERWATCH_INGEST_ENABLED.value
  ),
  OVERWATCH_INGEST_URL: readOptionalSecret('OVERWATCH_INGEST_URL', () => Resource.OVERWATCH_INGEST_URL.value),
  OVERWATCH_INGEST_KEY: readOptionalSecret('OVERWATCH_INGEST_KEY', () => Resource.OVERWATCH_INGEST_KEY.value),
  // JSON map of productId -> ingest key, for other products this deployment serves.
  OVERWATCH_PRODUCT_INGEST_KEYS: readOptionalSecret(
    'OVERWATCH_PRODUCT_INGEST_KEYS',
    () => Resource.OVERWATCH_PRODUCT_INGEST_KEYS.value
  ),
  B4M_ANALYTICS_ENABLED: readOptionalSecret('B4M_ANALYTICS_ENABLED', () => Resource.B4M_ANALYTICS_ENABLED.value),
  OVERWATCH_PSEUDONYM_SALT: readOptionalSecret(
    'OVERWATCH_PSEUDONYM_SALT',
    () => Resource.OVERWATCH_PSEUDONYM_SALT.value
  ),
  // JSON map of product slug -> Slack webhook for the QA status alarm (server/qa/evaluateAlarm.ts).
  QA_ALARM_SLACK_WEBHOOKS: readOptionalSecret('QA_ALARM_SLACK_WEBHOOKS', () => Resource.QA_ALARM_SLACK_WEBHOOKS.value),
  // Optional Atlas Administration API service account for the status page database view
  // (apps/client/server/admin/statusPage/atlasReader.ts). All three unset or placeholder disables it.
  STATUS_ATLAS_CLIENT_ID: readOptionalSecret('STATUS_ATLAS_CLIENT_ID', () => Resource.STATUS_ATLAS_CLIENT_ID.value),
  STATUS_ATLAS_CLIENT_SECRET: readOptionalSecret(
    'STATUS_ATLAS_CLIENT_SECRET',
    () => Resource.STATUS_ATLAS_CLIENT_SECRET.value
  ),
  STATUS_ATLAS_PROJECT_ID: readOptionalSecret('STATUS_ATLAS_PROJECT_ID', () => Resource.STATUS_ATLAS_PROJECT_ID.value),
  STAGE: Resource.App.stage,
} as const;

const isProduction = () => Resource.App.stage === 'production';

// True only for local development, never in deployed environments.
const isDevelopment = () => {
  const isLocal = process.env.IS_LOCAL === 'true';
  const isDevEnv = process.env.NODE_ENV === 'development';
  const isNotDeployedStage = Resource.App.stage !== 'production' && Resource.App.stage !== 'staging';

  return (isLocal || isDevEnv) && isNotDeployedStage;
};

// True on stages deployed from this repo's infra (CloudFront sets ORIGIN_VERIFY_SECRET), never
// for local development or a self-hosted install. infra/web.ts omits that secret when
// DISABLE_ORIGIN_VERIFY='true', so such a stage reads as not deployed here too.
const isDeployedStage = () => Boolean(process.env.ORIGIN_VERIFY_SECRET) && process.env.B4M_SELF_HOST !== 'true';

// E2E test endpoint guard - allows /api/test/* on local dev, preview, and staging deployments.
// Set via E2E_ENDPOINTS_ENABLED env var (injected by SST for preview/staging stages) or isDevelopment().
// Explicitly blocks production as defense-in-depth even if E2E_ENDPOINTS_ENABLED is accidentally set.
const isE2EEnabled = () => {
  if (Resource.App.stage === 'production') return false;
  if (process.env.E2E_ENDPOINTS_ENABLED === 'true') return true;
  return isDevelopment();
};

export { Config, isProduction, isDevelopment, isDeployedStage, isE2EEnabled };

// Overlay-declared secrets: read by name, never as a typed Resource.<x> field.
export { readContributedSecret, registerContributedSecrets } from './contributedSecrets';
