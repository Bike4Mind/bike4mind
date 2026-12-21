import { Resource } from 'sst';
import { buildLinkHosts } from '@bike4mind/common/status';
import { bedrockClientCredentials, isUnconfiguredSecret, type ModelBackend } from '@bike4mind/common';
import {
  adminSettingsRepository,
  IntegrationHealthCheck,
  INTEGRATION_HEALTH_INTEGRATIONS,
  modelCatalogRepository,
} from '@bike4mind/database';
import { Logger } from '@bike4mind/observability';
import { getSettingsMap, getSettingsValue } from '@bike4mind/utils';
import { assertUrlAllowed, fetchPinned } from '../utils/ssrfProtection';
import { Config } from '../utils/config';
import { getMailConfigStatus, isUnauthenticatedSmtpRelay, statusTransportKind } from '../utils/mailer/configStatus';
import { createS3BreakGlassSource } from './breakglass/s3Source';
import { createS3ExternalStore } from './externalWatch';
import type { BreakGlassSource } from './breakglass/reconcile';
import { statusSiteConfigured, statusSiteOrigin } from './config';
import { readAgentQueueDepth } from './probes/agentQueue';
import { listFilesProbePrefix } from './probes/filesStorage';
import { readGenerationJobCounts } from './probes/generationJobs';
import { createSmtpVerifier, readSesAccount } from './probes/mailTransport';
import { STATUS_AGENT_QUEUE_URL_ENV, STATUS_FILES_BUCKET_ENV, STATUS_REALTIME_ALARMS_ENV } from './probes/probeTargets';
import { PROVIDER_KEY_CHECKS } from './probes/providerKey';
import { readAlarmStates } from './probes/realtimeAlarms';
import { createBedrockControlPlane } from '../modelDiscovery/bedrockControlPlane';
import { getEffectiveApiKeyByBackend } from '../services/operationsModelService';
import { configuredSignInStrategies } from './derive';
import { createMongoPublisher } from './publish/mongoPublisher';
import { createS3Publisher } from './publish/s3Publisher';
import { createMongoSyncState } from './publish/s3SyncState';
import type { StatusPublisher } from './publish/types';
import {
  collectStatusDefinitions,
  type DeriveContext,
  type ExternalCheckFile,
  type AgentQueueProbeTarget,
  type AlarmProbeTarget,
  type FilesProbeTarget,
  type IntegrationHealthRow,
  type MailProbeTarget,
  type ProbeContext,
  type ProviderKeyProbeTarget,
  type ServerStatusValue,
  type SiteKey,
  type SiteProbeTarget,
  SITE_KEYS,
} from './registry';
import type { PublishRuntime, StatusPageConfig } from './snapshot';
import { VENDOR_CATALOG } from './vendorCatalog';

export interface StatusRunSettings {
  enabled: boolean;
  vendorFeedsEnabled: boolean;
  serverStatus: ServerStatusValue | null;
}

/** What the probes read from outside the process; the tick adds its own clock, signal and sleep. */
export interface ProbeEnvironment {
  fetch: typeof fetch;
  vendorFetch: typeof fetch;
  appHealthUrl: string | null;
  chatCompletionBaseUrl: string | null;
  wsGatewayHealthUrl: string | null;
  mail: MailProbeTarget | null;
  generationJobs: ProbeContext['generationJobs'];
  files: FilesProbeTarget | null;
  agentQueue: AgentQueueProbeTarget | null;
  realtimeAlarms: AlarmProbeTarget | null;
  sites: ProbeContext['sites'];
  oidcDiscoveryUrl: string | null;
  providerKeys: ProviderKeyProbeTarget | null;
  latestIntegrationHealth(name: string): Promise<IntegrationHealthRow | null>;
}

/** Self-host probes over the internal address, like the app health probe; null without one. */
function oidcDiscoveryUrl(selfHost: boolean, appUrl?: string): string | null {
  const appBase = selfHost ? process.env.APP_INTERNAL_URL : (appUrl ?? process.env.APP_URL);
  return joinUrl(appBase, '/.well-known/openid-configuration');
}

export interface StatusEnvironment {
  settings(): Promise<StatusRunSettings>;
  deriveContext(): Promise<DeriveContext>;
  probes(): ProbeEnvironment;
  page(): StatusPageConfig;
  publishers(): StatusPublisher[];
  /** Null when no status site is configured, so break-glass reconcile stays inert. */
  breakGlassSource(): BreakGlassSource | null;
  /** The off-app watcher's external.json; absent where no watcher runs, and throws on a read failure. */
  readExternal?(): Promise<ExternalCheckFile | null>;
  publishRuntime(): Promise<PublishRuntime>;
}

const SETTING_NAMES = ['statusPageEnabled', 'statusPageVendorFeedsEnabled', 'serverStatus'] as const;

export function buildPageConfig(
  env: NodeJS.ProcessEnv,
  options: { appUrl?: string; supportEmail?: string | null } = {}
): StatusPageConfig {
  const appUrl = (options.appUrl ?? env.APP_URL ?? '').trim().replace(/\/+$/, '');
  const siteOrigin = statusSiteOrigin(env, appUrl);
  const brand = env.APP_NAME?.trim();
  return {
    title: brand ? `${brand} Status` : 'Status',
    appUrl,
    statusPageUrl: siteOrigin ?? `${appUrl}/status`,
    linkHosts: buildLinkHosts([
      appUrl,
      siteOrigin,
      ...VENDOR_CATALOG.filter(entry => entry.publicNaming).map(entry => entry.statusPageUrl),
    ]),
    supportEmail: options.supportEmail ?? null,
  };
}

function joinUrl(base: string | undefined, path: string): string | null {
  const trimmed = base?.trim().replace(/\/+$/, '');
  return trimmed ? `${trimmed}${path}` : null;
}

function chatCompletionBase(selfHost: boolean): string | null {
  if (selfHost) return process.env.CHAT_COMPLETION?.trim().replace(/\/+$/, '') || null;
  try {
    const linked = (Resource as unknown as { ChatCompletion?: { url?: string } }).ChatCompletion?.url;
    return (process.env.CHAT_COMPLETION_ORIGIN_URL || linked || '').replace(/\/+$/, '') || null;
  } catch {
    return null;
  }
}

async function modelBackends(): Promise<string[]> {
  try {
    const backends = new Set<string>();
    for (const row of await modelCatalogRepository.rowsInForce()) {
      const patch = row.patch as { backend?: unknown; private?: unknown; lifecycle?: { status?: unknown } };
      const status = patch.lifecycle?.status;
      if (typeof patch.backend !== 'string' || patch.private === true) continue;
      if (status === 'unlisted' || status === 'retired') continue;
      backends.add(patch.backend);
    }
    return [...backends].sort();
  } catch (error) {
    Logger.warn('[status] could not read the model catalog', {
      errorClass: error instanceof Error ? error.name : 'UnknownError',
    });
    return [];
  }
}

/** Self-host always sends over SMTP; a hosted process knows its backend only when the stage handed it the transport name. */
function mailBackendKnown(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.B4M_SELF_HOST === 'true') return true;
  const named = env.MAIL_STATUS_TRANSPORT !== undefined ? env.MAIL_STATUS_TRANSPORT : env.MAIL_TRANSPORT;
  return !!named?.trim();
}

/** The backend this process knows it sends through, or null when that is unknown or its settings are incomplete. */
function mailTarget(): MailProbeTarget | null {
  if (!mailBackendKnown()) return null;
  const kind = statusTransportKind();
  if (!getMailConfigStatus(kind).configured) return null;
  if (kind === 'ses') return { kind, account: readSesAccount };
  const authenticated = !isUnauthenticatedSmtpRelay();
  return {
    kind,
    verify: createSmtpVerifier({
      host: Config.MAIL_HOST,
      port: Config.MAIL_PORT,
      ...(authenticated ? { username: Config.MAIL_USERNAME, password: Config.MAIL_PASSWORD } : {}),
    }),
  };
}

/**
 * Resolves the platform key (admin setting, else the self-host env) per check and returns only the
 * status code; the key and the response body never leave this closure.
 */
export function providerKeyTarget(fetchImpl: typeof fetch = fetch): ProviderKeyProbeTarget {
  return {
    async check(backend, signal) {
      if (backend === 'bedrock') {
        if (bedrockClientCredentials() === null) return null;
        await createBedrockControlPlane().listFoundationModels(signal ?? new AbortController().signal);
        return { status: 200 };
      }
      const entry = PROVIDER_KEY_CHECKS[backend];
      if (!entry) return null;
      const key = await getEffectiveApiKeyByBackend('system', backend as ModelBackend);
      if (!key || isUnconfiguredSecret(key)) return null;
      const response = await fetchImpl(entry.url, { headers: entry.headers(key), redirect: 'manual', signal });
      await response.body?.cancel().catch(() => undefined);
      return { status: response.status };
    },
  };
}

/** The stage names these only where the tick holds the matching read grant (infra/statusProbeAccess.ts). */
export function filesTarget(env: NodeJS.ProcessEnv = process.env): FilesProbeTarget | null {
  const bucket = env[STATUS_FILES_BUCKET_ENV]?.trim();
  return bucket ? { list: signal => listFilesProbePrefix(bucket, signal) } : null;
}

export function agentQueueTarget(env: NodeJS.ProcessEnv = process.env): AgentQueueProbeTarget | null {
  const queueUrl = env[STATUS_AGENT_QUEUE_URL_ENV]?.trim();
  return queueUrl ? { depth: signal => readAgentQueueDepth(queueUrl, signal) } : null;
}

export function realtimeAlarmsTarget(env: NodeJS.ProcessEnv = process.env): AlarmProbeTarget | null {
  const names = [
    ...new Set(
      (env[STATUS_REALTIME_ALARMS_ENV] ?? '')
        .split(',')
        .map(name => name.trim())
        .filter(Boolean)
    ),
  ];
  return names.length > 0 ? { states: signal => readAlarmStates(names, signal) } : null;
}

const SITE_ENV: Readonly<Record<SiteKey, { url: string; marker: string }>> = {
  website: { url: 'WEBSITE_URL', marker: 'STATUS_WEBSITE_MARKER' },
  docs: { url: 'DOCS_URL', marker: 'STATUS_DOCS_MARKER' },
};

/** The site's page and marker, or null unless both are set and the address is http(s). */
export function siteTarget(site: SiteKey, env: NodeJS.ProcessEnv = process.env): SiteProbeTarget | null {
  const raw = env[SITE_ENV[site].url]?.trim();
  const marker = env[SITE_ENV[site].marker]?.trim();
  if (!raw || !marker) return null;
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' || url.protocol === 'http:' ? { url: url.href, marker } : null;
  } catch {
    return null;
  }
}

const vendorFetch: typeof fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  await assertUrlAllowed(url);
  return fetchPinned(url, { ...init, redirect: 'manual' });
};

const s3PublisherCache = new Map<string, StatusPublisher>();

/** Test seam: forgets the publishers, and with them their clients. */
export const resetS3Publishers = (): void => s3PublisherCache.clear();

/** The S3 publisher exists only with a status site, its bucket and the bucket's region all set; one per process, so its client is reused across ticks. */
export function s3Publishers(env: NodeJS.ProcessEnv = process.env): StatusPublisher[] {
  const bucket = env.STATUS_SNAPSHOT_BUCKET?.trim();
  const region = env.STATUS_SNAPSHOT_REGION?.trim();
  if (!bucket || !region || !statusSiteConfigured(env)) return [];
  const cacheKey = JSON.stringify([bucket, region]);
  let publisher = s3PublisherCache.get(cacheKey);
  if (!publisher) {
    publisher = createS3Publisher({ bucket, region, state: createMongoSyncState() });
    s3PublisherCache.set(cacheKey, publisher);
  }
  return [publisher];
}

/** Same gate as s3Publishers plus the private journal bucket; a fresh source per tick so the journal is re-listed. */
export function breakGlassSource(env: NodeJS.ProcessEnv = process.env): BreakGlassSource | null {
  const snapshotBucket = env.STATUS_SNAPSHOT_BUCKET?.trim();
  const privateBucket = env.STATUS_PRIVATE_BUCKET?.trim();
  const region = env.STATUS_SNAPSHOT_REGION?.trim();
  if (!snapshotBucket || !privateBucket || !region || !statusSiteConfigured(env)) return null;
  return createS3BreakGlassSource({ snapshotBucket, privateBucket, region });
}

const EXTERNAL_READ_TIMEOUT_MS = 2_000;

/** Same gate as s3Publishers plus STATUS_EXTERNAL_WATCH_REGION, which is set only where the watcher is deployed. */
export function externalCheckReader(
  env: NodeJS.ProcessEnv = process.env,
  client?: Parameters<typeof createS3ExternalStore>[1]
): (() => Promise<ExternalCheckFile | null>) | null {
  const bucket = env.STATUS_SNAPSHOT_BUCKET?.trim();
  const region = env.STATUS_SNAPSHOT_REGION?.trim();
  const watchRegion = env.STATUS_EXTERNAL_WATCH_REGION?.trim();
  if (!bucket || !region || !watchRegion || !statusSiteConfigured(env)) return null;
  const store = createS3ExternalStore({ bucket, region, unlisted: true }, client);
  return async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('external read timed out')), EXTERNAL_READ_TIMEOUT_MS);
    });
    try {
      const raw = await Promise.race([store.read(), timeout]);
      if (raw === null) return null;
      const parsed: unknown = JSON.parse(raw);
      return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
        ? (parsed as ExternalCheckFile)
        : null;
    } finally {
      clearTimeout(timer);
    }
  };
}

/** The deployed environment's inputs. `appUrl` overrides APP_URL for a run from a local script. */
export function createStatusEnvironment(options: { appUrl?: string } = {}): StatusEnvironment {
  const selfHost = process.env.B4M_SELF_HOST === 'true';
  const readExternal = externalCheckReader() ?? undefined;
  const page = () =>
    buildPageConfig(process.env, {
      appUrl: options.appUrl,
      supportEmail: isUnconfiguredSecret(Config.SUPPORT_EMAIL) ? null : Config.SUPPORT_EMAIL.trim().toLowerCase(),
    });

  const environment: StatusEnvironment = {
    async settings() {
      const settings = await getSettingsMap(
        { adminSettings: adminSettingsRepository },
        { names: [...SETTING_NAMES], skipCache: true }
      );
      const serverStatus = getSettingsValue('serverStatus', settings);
      return {
        enabled: getSettingsValue('statusPageEnabled', settings, false),
        vendorFeedsEnabled: getSettingsValue('statusPageVendorFeedsEnabled', settings, true),
        serverStatus:
          serverStatus === 'live' || serverStatus === 'maintenance' || serverStatus === 'offline' ? serverStatus : null,
      };
    },

    async deriveContext() {
      const backends = await modelBackends();
      const mail = getMailConfigStatus();
      return {
        selfHost,
        signInStrategies: configuredSignInStrategies({
          GOOGLE_CLIENT_ID: Config.GOOGLE_CLIENT_ID,
          GOOGLE_CLIENT_SECRET: Config.GOOGLE_CLIENT_SECRET,
          GITHUB_CLIENT_ID: Config.GITHUB_CLIENT_ID,
          GITHUB_CLIENT_SECRET: Config.GITHUB_CLIENT_SECRET,
          APPLE_CLIENT_ID: Config.APPLE_CLIENT_ID,
          APPLE_TEAM_ID: Config.APPLE_TEAM_ID,
          APPLE_KEY_ID: Config.APPLE_KEY_ID,
          APPLE_PRIVATE_KEY: Config.APPLE_PRIVATE_KEY,
        }),
        integrations: INTEGRATION_HEALTH_INTEGRATIONS,
        modelBackends: backends,
        billingConfigured: !isUnconfiguredSecret(Config.STRIPE_SECRET_KEY),
        mediaConfigured: backends.includes('bfl'),
        notificationsConfigured: mail.configured,
        mailProbed: mailTarget() !== null,
        filesProbed: filesTarget() !== null,
        agentQueueProbed: agentQueueTarget() !== null,
        realtimeAlarmsProbed: realtimeAlarmsTarget() !== null,
        probedSites: SITE_KEYS.filter(site => siteTarget(site) !== null),
        signInProviderProbed: oidcDiscoveryUrl(selfHost, options.appUrl) !== null,
      };
    },

    probes() {
      const appBase = selfHost ? process.env.APP_INTERNAL_URL : (options.appUrl ?? process.env.APP_URL);
      return {
        fetch,
        vendorFetch,
        appHealthUrl: joinUrl(appBase, '/api/health'),
        chatCompletionBaseUrl: chatCompletionBase(selfHost),
        wsGatewayHealthUrl: selfHost ? joinUrl(process.env.WEBSOCKET_MANAGEMENT_ENDPOINT, '/health') : null,
        mail: mailTarget(),
        generationJobs: { counts: readGenerationJobCounts },
        files: filesTarget(),
        agentQueue: agentQueueTarget(),
        realtimeAlarms: realtimeAlarmsTarget(),
        sites: { website: siteTarget('website'), docs: siteTarget('docs') },
        oidcDiscoveryUrl: oidcDiscoveryUrl(selfHost, options.appUrl),
        providerKeys: providerKeyTarget(),
        async latestIntegrationHealth(name) {
          const integration = INTEGRATION_HEALTH_INTEGRATIONS.find(known => known === name);
          if (!integration) return null;
          const row = await IntegrationHealthCheck.findOne({ integration }).sort({ checkedAt: -1 }).lean();
          return row
            ? {
                id: String(row._id),
                status: row.status,
                configMissing: row.configMissing === true,
                latencyMs: row.latencyMs,
                statusCode: row.statusCode ?? null,
                error: row.error ?? null,
                checkedAt: row.checkedAt,
              }
            : null;
        },
      };
    },

    page,
    publishers: () => [createMongoPublisher(), ...s3Publishers()],
    breakGlassSource: () => breakGlassSource(),
    ...(readExternal ? { readExternal } : {}),

    async publishRuntime() {
      return {
        clock: () => new Date(),
        publishers: environment.publishers(),
        page: page(),
        probes: collectStatusDefinitions(await environment.deriveContext()).probes,
      };
    },
  };
  return environment;
}
