import {
  assertContractLevels,
  describeDroppedContributions,
  evaluateTier1Secrets,
  formatTier1DeployFailure,
  partitionContributed,
  type Tier1SecretStatus,
} from '@bike4mind/infra';
import {
  contributedContractLevels,
  contributedInfraResources,
  coreEnvNames,
  coreResourceNames,
} from './premium-generated/infraResources.generated';
import { PRODUCTION_STAGES } from './constants';
import { splitContributedForEcs } from './contributedSecretRouting';

export const secrets = {
  MONGODB_URI: new sst.Secret('MONGODB_URI', 'my-secret-placeholder-value'),
  SESSION_SECRET: new sst.Secret('SESSION_SECRET', 'my-secret-placeholder-value'),
  JWT_SECRET: new sst.Secret('JWT_SECRET', 'my-secret-placeholder-value'),
  SLACK_WEBHOOK_URL: new sst.Secret('SLACK_WEBHOOK_URL', 'not-configured'),
  SLACK_FEEDBACK_DESTINATIONS: new sst.Secret('SLACK_FEEDBACK_DESTINATIONS', 'not-configured'),
  SLACK_ERROR_REPORTING_WEBHOOK_URL: new sst.Secret('SLACK_ERROR_REPORTING_WEBHOOK_URL', 'not-configured'),
  SLACK_ALARMS_WEBHOOK_URL: new sst.Secret('SLACK_ALARMS_WEBHOOK_URL', 'not-configured'),
  // Cost-category alarms (apps/workers/src/events/alarmSlackMessage.ts) post here when set;
  // otherwise they fall through to SLACK_ALARMS_WEBHOOK_URL like every other alarm.
  SLACK_COST_ALARMS_WEBHOOK_URL: new sst.Secret('SLACK_COST_ALARMS_WEBHOOK_URL', 'not-configured'),
  GOOGLE_CLIENT_ID: new sst.Secret('GOOGLE_CLIENT_ID', 'not-configured'),
  GOOGLE_CLIENT_SECRET: new sst.Secret('GOOGLE_CLIENT_SECRET', 'not-configured'),
  GITHUB_CLIENT_ID: new sst.Secret('GITHUB_CLIENT_ID', 'not-configured'),
  GITHUB_CLIENT_SECRET: new sst.Secret('GITHUB_CLIENT_SECRET', 'not-configured'),
  // Sign in with Apple. Client id is the Services ID; the private key is the .p8 PEM (newlines kept or
  // escaped as \n) used to sign the JWT client secret. Unconfigured = the Apple strategy is not registered.
  APPLE_CLIENT_ID: new sst.Secret('APPLE_CLIENT_ID', 'not-configured'),
  APPLE_TEAM_ID: new sst.Secret('APPLE_TEAM_ID', 'not-configured'),
  APPLE_KEY_ID: new sst.Secret('APPLE_KEY_ID', 'not-configured'),
  APPLE_PRIVATE_KEY: new sst.Secret('APPLE_PRIVATE_KEY', 'not-configured'),
  // Read-only GitHub App that feeds data lakes (contents:read + metadata:read, installed on selected
  // repositories only). Separate from the MCP OAuth app and OrgGitHubConnection automation on purpose.
  // The client id/secret are the App's own OAuth credentials, used to prove the installer can see the
  // installation. The private key is the PEM, newlines kept or escaped as \n.
  // App settings: Callback URL <app origin>/data-lakes/github/callback (the SPA page that finishes a
  // connect), "Request user authorization (OAuth) during installation" on, "Redirect on update" on.
  // GitHub greys out the Setup URL once OAuth-during-install is on, so it needs no value.
  GITHUB_LAKE_APP_CLIENT_ID: new sst.Secret('GITHUB_LAKE_APP_CLIENT_ID', 'not-configured'),
  GITHUB_LAKE_APP_CLIENT_SECRET: new sst.Secret('GITHUB_LAKE_APP_CLIENT_SECRET', 'not-configured'),
  GITHUB_LAKE_APP_ID: new sst.Secret('GITHUB_LAKE_APP_ID', 'not-configured'),
  GITHUB_LAKE_APP_PRIVATE_KEY: new sst.Secret('GITHUB_LAKE_APP_PRIVATE_KEY', 'not-configured'),
  GITHUB_LAKE_APP_SLUG: new sst.Secret('GITHUB_LAKE_APP_SLUG', 'not-configured'),
  // HMAC secret for the App's single webhook (pages/api/webhooks/github/lake.ts: pushes and
  // installation revokes); unset means deliveries are refused.
  GITHUB_LAKE_APP_WEBHOOK_SECRET: new sst.Secret('GITHUB_LAKE_APP_WEBHOOK_SECRET', 'not-configured'),
  // APNs push delivery for first-party native clients (token auth). Any one left on 'not-configured'
  // disables push end to end: publishers skip the event and the sendPush consumer no-ops
  // (packages/server-utils/src/utils/pushDelivery.ts). APNS_KEY is the .p8 PEM, newlines kept or
  // escaped as \n; APNS_TOPIC is the client's bundle id.
  APNS_KEY_ID: new sst.Secret('APNS_KEY_ID', 'not-configured'),
  APNS_TEAM_ID: new sst.Secret('APNS_TEAM_ID', 'not-configured'),
  APNS_KEY: new sst.Secret('APNS_KEY', 'not-configured'),
  APNS_TOPIC: new sst.Secret('APNS_TOPIC', 'not-configured'),
  // FCM push delivery to the Android client: the Firebase service account JSON, verbatim. Left on
  // 'not-configured', Android push is off (APNs is unaffected). It is a secret because it holds a private key.
  FCM_SERVICE_ACCOUNT: new sst.Secret('FCM_SERVICE_ACCOUNT', 'not-configured'),
  STRIPE_SECRET_KEY: new sst.Secret('STRIPE_SECRET_KEY', 'not-configured'),
  STRIPE_PUBLISHABLE_KEY: new sst.Secret('STRIPE_PUBLISHABLE_KEY', 'not-configured'),
  STRIPE_WEBHOOK_SECRET: new sst.Secret('STRIPE_WEBHOOK_SECRET', 'not-configured'),
  SUPPORT_EMAIL: new sst.Secret('SUPPORT_EMAIL', 'not-configured'),
  MAIL_FROM: new sst.Secret('MAIL_FROM', 'not-configured'),
  MAIL_HOST: new sst.Secret('MAIL_HOST', 'not-configured'),
  MAIL_PORT: new sst.Secret('MAIL_PORT', 'not-configured'),
  MAIL_USERNAME: new sst.Secret('MAIL_USERNAME', 'not-configured'),
  MAIL_PASSWORD: new sst.Secret('MAIL_PASSWORD', 'not-configured'),
  ANTHROPIC_API_KEY: new sst.Secret('ANTHROPIC_API_KEY', 'not-configured'),
  // Anthropic Admin API key for billing/spend reconciliation (cost_report endpoint).
  // Requires an admin-scoped key from console.anthropic.com.
  // The spend crons read it from the store in infra/providerAdminKeys.ts where that exists; this is the fallback.
  ANTHROPIC_ADMIN_API_KEY: new sst.Secret('ANTHROPIC_ADMIN_API_KEY', 'not-configured'),
  // Cloudflare Turnstile secret key; the check stays off until a real value is set.
  TURNSTILE_SECRET_KEY: new sst.Secret('TURNSTILE_SECRET_KEY', 'not-configured'),
  GEMINI_API_KEY: new sst.Secret('GEMINI_API_KEY', 'not-configured'),
  // Deployment-level provider keys for model discovery (spec 5.7). Discovery has
  // no user, so its only other source is the admin demo-key tier, which exists
  // for a different purpose - a stage without one would silently stop watching
  // its two largest catalog surfaces. All are manifest-optional, so a stage
  // that leaves them at the default just reports those sources unconfigured.
  OPENAI_API_KEY: new sst.Secret('OPENAI_API_KEY', 'not-configured'),
  // OpenAI admin API key for billing/spend reconciliation (usage endpoint).
  // Requires an org-admin-scoped key from platform.openai.com.
  // The spend crons read it from the store in infra/providerAdminKeys.ts where that exists; this is the fallback.
  OPENAI_ADMIN_API_KEY: new sst.Secret('OPENAI_ADMIN_API_KEY', 'not-configured'),
  XAI_API_KEY: new sst.Secret('XAI_API_KEY', 'not-configured'),
  MOONSHOT_API_KEY: new sst.Secret('MOONSHOT_API_KEY', 'not-configured'),
  DEEPSEEK_API_KEY: new sst.Secret('DEEPSEEK_API_KEY', 'not-configured'),
  OKTA_AUDIENCE: new sst.Secret('OKTA_AUDIENCE', 'not-configured'),
  OKTA_CLIENT_ID: new sst.Secret('OKTA_CLIENT_ID', 'not-configured'),
  OKTA_CLIENT_SECRET: new sst.Secret('OKTA_CLIENT_SECRET', 'not-configured'),
  // When 'true', SST-sourced Okta config uses the org-level auth server directly
  // instead of the custom /oauth2/default path. Lets a stage whose tenant has no
  // custom auth server (e.g. trial orgs) skip the doomed custom discovery — and the
  // ERROR it logs on every cold start before the in-memory org-level demotion kicks
  // in (#9000 / #9176 follow-up). Defaults 'false' to preserve existing behavior.
  OKTA_USE_ORG_AUTH_SERVER: new sst.Secret('OKTA_USE_ORG_AUTH_SERVER', 'false'),
  NPM_TOKEN: new sst.Secret('NPM_TOKEN', 'not-configured'),
  SLACK_SIGNING_SECRET: new sst.Secret('SLACK_SIGNING_SECRET', 'not-configured'),
  SLACK_APP_ID: new sst.Secret('SLACK_APP_ID', 'not-configured'),
  SLACK_CLIENT_ID: new sst.Secret('SLACK_CLIENT_ID', 'not-configured'),
  SLACK_CLIENT_SECRET: new sst.Secret('SLACK_CLIENT_SECRET', 'not-configured'),
  SLACK_OAUTH_REDIRECT_URI: new sst.Secret('SLACK_OAUTH_REDIRECT_URI', 'not-configured'),
  // Secret encryption key for encrypting secrets stored in database (AES-256-GCM)
  // Generate with: openssl rand -hex 32
  SECRET_ENCRYPTION_KEY: new sst.Secret('SECRET_ENCRYPTION_KEY', 'my-secret-placeholder-value'),
  // KMS-wrapped per-stage data key (base64). Minted by packages/scripts/src/create-wrapped-stage-data-key.ts
  SECRET_DATA_KEY_WRAPPED: new sst.Secret('SECRET_DATA_KEY_WRAPPED', 'not-configured'),
  // Wraps memory principal keys (openssl rand -hex 32). Rotate only by the procedure in
  // docs/security/credential-storage.md: a plain replacement makes every wrapped key unreadable.
  MEMORY_KEY_SECRET: new sst.Secret('MEMORY_KEY_SECRET', 'not-configured'),
  // The outgoing MEMORY_KEY_SECRET while rotating; 'not-configured' otherwise
  MEMORY_KEY_SECRET_PREVIOUS: new sst.Secret('MEMORY_KEY_SECRET_PREVIOUS', 'not-configured'),
  // Previous encryption key for key rotation - set this to the old key when rotating
  SECRET_ENCRYPTION_KEY_PREVIOUS: new sst.Secret('SECRET_ENCRYPTION_KEY_PREVIOUS', 'not-configured'),
  // Root secret for HMAC signatures (per-purpose keys are derived from it). Unset: signatures use
  // SECRET_ENCRYPTION_KEY. Generate with: openssl rand -hex 32
  HMAC_SIGNING_SECRET: new sst.Secret('HMAC_SIGNING_SECRET', 'not-configured'),
  // The secret that signed older values while they are still honoured; set it when rotating
  HMAC_SIGNING_SECRET_PREVIOUS: new sst.Secret('HMAC_SIGNING_SECRET_PREVIOUS', 'not-configured'),
  // Shared-secret bearer authenticating the frontend's internal /process dispatch to the
  // always-on ChatCompletion service (see server/utils/dispatchQuest.ts +
  // server/chatCompletion/internal/route.ts). Dedicated so the AES encryption key
  // (SECRET_ENCRYPTION_KEY) is never presented as a network auth token. Rotate freely.
  // Generate with: openssl rand -hex 32
  CHAT_COMPLETION_INTERNAL_SECRET: new sst.Secret('CHAT_COMPLETION_INTERNAL_SECRET', 'my-secret-placeholder-value'),
  // Secrets for Website Security (OWASP ZAP) integration
  // Configure these per environment using `sst secret set` and mirror them
  // into the corresponding GitHub environment secrets.
  SECOPS_ZAP_DISPATCH_TOKEN: new sst.Secret('SECOPS_ZAP_DISPATCH_TOKEN', 'not-configured'),
  SECOPS_ZAP_INGEST_TOKEN: new sst.Secret('SECOPS_ZAP_INGEST_TOKEN', 'not-configured'),
  GITHUB_ZAP_REF: new sst.Secret('GITHUB_ZAP_REF', 'main'),
  // Secrets for Cloud Security (Prowler) integration
  // Configure these per environment using `sst secret set` and mirror them
  // into the corresponding GitHub environment secrets.
  SECOPS_PROWLER_INGEST_TOKEN: new sst.Secret('SECOPS_PROWLER_INGEST_TOKEN', 'not-configured'),
  // Secret for Active Defense (in-product attack simulation) ingest endpoint.
  // Set per stage: sst secret set SECOPS_ATTACK_SIMULATION_INGEST_TOKEN <value> --stage <stage>
  SECOPS_ATTACK_SIMULATION_INGEST_TOKEN: new sst.Secret('SECOPS_ATTACK_SIMULATION_INGEST_TOKEN', 'not-configured'),
  // Identifies main/source deployments (bike4mind staging + production)
  // Set to 'true' on main staging (dev stage) and main production to enable source-only features
  // Fork deployments should NOT have this set (defaults to 'false')
  // Used by: the admin deployment descriptor (fork detection)
  IS_SOURCE_DEPLOYMENT: new sst.Secret('IS_SOURCE_DEPLOYMENT', 'false'),
  // Shared secret for authenticating rate limit ingest requests from MCP Lambda
  RATE_LIMIT_INGEST_TOKEN: new sst.Secret('RATE_LIMIT_INGEST_TOKEN', 'not-configured'),
  // NCMEC CyberTipline ESP credentials for 18 U.S.C. section 2258A reporting.
  // Obtain from your NCMEC ESP representative. Set per stage via `sst secret set`.
  // NCMEC_USE_SANDBOX must be 'true' on non-production stages.
  NCMEC_ESP_ID: new sst.Secret('NCMEC_ESP_ID', 'not-configured'),
  NCMEC_API_KEY: new sst.Secret('NCMEC_API_KEY', 'not-configured'),
  NCMEC_USE_SANDBOX: new sst.Secret('NCMEC_USE_SANDBOX', 'true'),
  NCMEC_ESP_EMAIL: new sst.Secret('NCMEC_ESP_EMAIL', 'not-configured'),
  // RSA private key for signing OIDC ID tokens (RS256). Base64-encoded PEM.
  // Generate with: openssl genrsa 2048 | base64 | tr -d '\n'
  // If not set, an ephemeral key is generated at runtime (dev only — NOT safe for production).
  OAUTH_RSA_PRIVATE_KEY: new sst.Secret('OAUTH_RSA_PRIVATE_KEY', 'not-configured'),
  // P-256 private key (PEM) that signs relay tickets (ES256); the relay holds only the public half.
  // Optional: unset, ticket minting answers 503 and nothing else is affected. Store the PEM itself
  // (not base64-wrapped): openssl ecparam -name prime256v1 -genkey -noout | openssl pkcs8 -topk8 -nocrypt
  RELAY_TICKET_SIGNING_KEY: new sst.Secret('RELAY_TICKET_SIGNING_KEY', 'not-configured'),
  // Header secret for the E2E test endpoints (/api/test/*). The deployer seeds a per-tier value
  // on every deploy; local stages: sst secret set E2E_CLEANUP_SECRET <value> --stage <stage>
  E2E_CLEANUP_SECRET: new sst.Secret('E2E_CLEANUP_SECRET', 'not-configured'),
  // Feature flag for the break-glass emergency-login endpoint.
  // Endpoint returns 404 by default — set to 'true' to activate during an OAuth outage.
  // Set per stage: sst secret set EMERGENCY_LOGIN_ENABLED "true" --stage <stage>
  EMERGENCY_LOGIN_ENABLED: new sst.Secret('EMERGENCY_LOGIN_ENABLED', 'false'),
  // Overwatch — Google Analytics Data API service account key (base64-encoded JSON)
  GA_SERVICE_ACCOUNT_KEY: new sst.Secret('GA_SERVICE_ACCOUNT_KEY', 'not-configured'),
  // Overwatch — Workspace email to impersonate via domain-wide delegation for GA access
  GA_IMPERSONATE_SUBJECT: new sst.Secret('GA_IMPERSONATE_SUBJECT', 'not-configured'),
  // Overwatch — YouTube Data API v3 key for public channel subscriber counts (Phase 0)
  // Generate an API key (not service account) in GCP restricted to YouTube Data API v3.
  // YouTube OAuth CLIENT_ID/SECRET are deferred to Phase 2 (#8078).
  YOUTUBE_API_KEY: new sst.Secret('YOUTUBE_API_KEY', 'not-configured'),
  // Overwatch — LinkedIn OAuth app credentials for token refresh and follower counts
  // Note: r_organization_social scope may require LinkedIn partner program approval.
  // End-to-end token refresh requires OAuth callback routes in #8079.
  LINKEDIN_CLIENT_ID: new sst.Secret('LINKEDIN_CLIENT_ID', 'not-configured'),
  LINKEDIN_CLIENT_SECRET: new sst.Secret('LINKEDIN_CLIENT_SECRET', 'not-configured'),
  // Bearer token for an internal service, plus the previous one for zero-downtime rotation.
  // 'not-configured' disables consumption.
  OPTIHASHI_INSTANCE_SERVICE_TOKEN: new sst.Secret('OPTIHASHI_INSTANCE_SERVICE_TOKEN', 'not-configured'),
  OPTIHASHI_INSTANCE_SERVICE_TOKEN_PREVIOUS: new sst.Secret(
    'OPTIHASHI_INSTANCE_SERVICE_TOKEN_PREVIOUS',
    'not-configured'
  ),
  // Overwatch HTTP ingest kill switch. Default 'true' (enabled).
  // Set to 'false' to disable the POST /api/overwatch/v1/events endpoint.
  // Per-stage. Flipping takes effect on next Lambda cold-start (~10-30min under traffic).
  // Force propagation: deploy a no-op commit, or cycle reserved concurrency in AWS Console.
  OVERWATCH_INGEST_ENABLED: new sst.Secret('OVERWATCH_INGEST_ENABLED', 'true'),
  // b4m → Overwatch analytics ingest. b4m is a client of the Overwatch HTTP ingest endpoint;
  // all three values are set per-stage via `sst secret set` (prod: --profile bike4mind-prod).
  // Migration to standalone Overwatch = repoint OVERWATCH_INGEST_URL + re-mint key. Zero code change.
  OVERWATCH_INGEST_URL: new sst.Secret('OVERWATCH_INGEST_URL', 'not-configured'),
  OVERWATCH_INGEST_KEY: new sst.Secret('OVERWATCH_INGEST_KEY', 'not-configured'),
  // Ingest keys for the other Overwatch products this deployment serves (premium overlays), as JSON:
  // {"<productId>": "<ingest key>"}. Each key is minted in Overwatch bound to its own productId, since
  // the ingest endpoint rejects an event whose productId is not the key's. Adding a product is a
  // secret change, not a code change. Set per-stage like the key above.
  OVERWATCH_PRODUCT_INGEST_KEYS: new sst.Secret('OVERWATCH_PRODUCT_INGEST_KEYS', 'not-configured'),
  // b4m-side kill switch for analytics emission. Set to 'false' to silence emission without
  // touching the receiver. Separate from OVERWATCH_INGEST_ENABLED (receiver-side).
  B4M_ANALYTICS_ENABLED: new sst.Secret('B4M_ANALYTICS_ENABLED', 'true'),
  // Permanent HMAC salt for pseudonymizing user._id before sending to Overwatch.
  // ⚠️  NEVER ROTATE — rotating re-pseudonymizes all users, breaks UserDay dedup, and resets
  //     retention history. Set once per stage and leave it. The ingest key rotates freely; this does not.
  // Generate: openssl rand -hex 32
  OVERWATCH_PSEUDONYM_SALT: new sst.Secret('OVERWATCH_PSEUDONYM_SALT', 'not-configured'),
  // QA status alarm (apps/client/server/qa/evaluateAlarm.ts). JSON map of product slug to a Slack
  // incoming-webhook URL: {"<product>": "https://hooks..."}. A product without an entry logs only.
  // Set per stage: sst secret set QA_ALARM_SLACK_WEBHOOKS '<json>' --stage <stage>
  QA_ALARM_SLACK_WEBHOOKS: new sst.Secret('QA_ALARM_SLACK_WEBHOOKS', 'not-configured'),
  // Optional Atlas Administration API service account for the status page database view
  // (apps/client/server/admin/statusPage/atlasReader.ts). Give it only the Project Read Only role on
  // this stage's project, and add the stage's egress addresses to its API access list. Left at the
  // placeholder, the view shows driver checks only. Set per stage:
  //   sst secret set STATUS_ATLAS_CLIENT_ID '<client id>' --stage <stage>
  //   sst secret set STATUS_ATLAS_CLIENT_SECRET '<client secret>' --stage <stage>
  //   sst secret set STATUS_ATLAS_PROJECT_ID '<project id>' --stage <stage>
  STATUS_ATLAS_CLIENT_ID: new sst.Secret('STATUS_ATLAS_CLIENT_ID', 'not-configured'),
  STATUS_ATLAS_CLIENT_SECRET: new sst.Secret('STATUS_ATLAS_CLIENT_SECRET', 'not-configured'),
  STATUS_ATLAS_PROJECT_ID: new sst.Secret('STATUS_ATLAS_PROJECT_ID', 'not-configured'),
};

assertContractLevels(contributedContractLevels);

// Without core names, nothing stops a contribution from shadowing a core resource or env var.
if ((coreResourceNames === null || coreEnvNames === null) && contributedInfraResources.secrets.length > 0) {
  throw new Error(
    '[infra] core resource names unknown (codegen ran without infra/); refusing to register contributed secrets. ' +
      'Re-run pnpm codegen with infra/ present.'
  );
}

const contributedSecretPartition = partitionContributed(
  contributedInfraResources.secrets,
  spec => spec.name,
  new Set([...(coreResourceNames ?? []), ...(coreEnvNames ?? []), ...Object.keys(secrets)])
);
for (const line of describeDroppedContributions('contributed secret', contributedSecretPartition)) {
  console.warn(`[infra] ${line}`);
}

// Overlay-declared secrets, keyed by their verbatim name so a secret that moves here from
// the core list above keeps its resource name and stored value.
export const contributedSecrets: Record<string, sst.Secret> = Object.fromEntries(
  contributedSecretPartition.registered.map(spec => [
    spec.name,
    new sst.Secret(spec.name, spec.placeholder ?? 'not-configured'),
  ])
);

export const contributedSecretRouting = splitContributedForEcs(contributedSecretPartition.registered);

/**
 * Plain env vars for the contributed secrets that asked for one (linking alone only sets SST_RESOURCE_*).
 * `except` omits names a consumer receives as task secrets instead, which must not also be plain environment.
 */
export function contributedSecretEnvironment(options: { except?: readonly string[] } = {}) {
  return Object.fromEntries(
    contributedSecretPartition.registered
      .filter(spec => spec.env && !options.except?.includes(spec.name))
      .map(spec => [spec.name, contributedSecrets[spec.name].value])
  );
}

export const allSecrets = [...Object.values(secrets), ...Object.values(contributedSecrets)];

/**
 * Value the stage will actually run with, read the same way sst.Secret reads it
 * (see .sst/platform/src/components/secret.ts): the CLI exports SST_SECRET_<NAME>
 * for every secret set on the stage or inherited from the account fallback, and
 * anything absent resolves to the placeholder declared above. `undefined` here
 * therefore means "never set", which evaluateTier1Secrets reports as a placeholder.
 *
 * Reading process.env rather than `secret.value` is deliberate: `.value` is a Pulumi
 * Output, so the check would land mid-update after resources had already been
 * created. This runs at config-evaluation time, before the first resource exists.
 */
function readResolvedSecret(name: string): string | undefined {
  return process.env[`SST_SECRET_${name}`];
}

/**
 * Refuse to deploy a stage whose security-critical secrets are still on the
 * placeholder defaults declared above. Those defaults are public - they ship in this
 * file - so a stage that never ran `sst secret set` is serving a credential anyone
 * can read, not an unconfigured feature.
 *
 * Enforced at deploy time rather than at boot or per request: a boot check takes a
 * stage down once it is already live, and a per-route check leaves every other
 * surface open, whereas this fails while the operator is still at the terminal that
 * can fix it. There is no override flag on purpose - the escape hatch is to set the
 * secret. Per-consumer rejection at the point of use is complementary, not a
 * substitute, and is tracked separately.
 *
 * Skipped on `sst remove`: refusing to tear a stage down because its secrets were
 * never set is pure downside, and preview cleanup depends on it.
 */
function assertTier1SecretsConfigured(): void {
  if ($cli.command === 'remove') return;

  const statuses: Tier1SecretStatus[] = evaluateTier1Secrets({
    stage: $app.stage,
    isProductionStage: PRODUCTION_STAGES.includes($app.stage),
    read: readResolvedSecret,
  });

  for (const status of statuses) {
    if (status.blocksDeploy || status.status === 'configured') continue;
    console.warn(`[secrets] ${status.name} is ${status.status} on stage "${$app.stage}": ${status.exposure}.`);
  }

  if (statuses.some(s => s.blocksDeploy)) {
    throw new Error(formatTier1DeployFailure($app.stage, statuses));
  }
}

assertTier1SecretsConfigured();
