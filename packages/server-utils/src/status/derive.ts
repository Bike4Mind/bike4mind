import type { StatusGroupDef } from '@bike4mind/common/status';
import { VENDOR_PROBE_PREFIX } from './componentState';
import { agentQueueProbe } from './probes/agentQueue';
import { appHealthProbe } from './probes/appHealth';
import { completionsHealthProbe } from './probes/completionsHealth';
import { externalReachabilityProbe } from './probes/externalInput';
import { filesStorageProbe } from './probes/filesStorage';
import { createIntegrationProbe } from './probes/integrations';
import { generationJobsProbe } from './probes/generationJobs';
import { mailTransportProbe } from './probes/mailTransport';
import { createOauthDiscoveryProbe, hasDiscoveryDocument, oauthProbeKey } from './probes/oauthDiscovery';
import { createProviderKeyProbe, isKeyCheckedBackend, providerKeyProbeKey } from './probes/providerKey';
import { realtimeAlarmsProbe } from './probes/realtimeAlarms';
import { selfhostWsProbe } from './probes/selfhostWs';
import { serverStatusProbe } from './probes/serverStatus';
import { SIGN_IN_PROVIDER_COMPONENT_KEY, signInProviderProbe } from './probes/signInProvider';
import { createSiteMarkerProbe, siteProbeKey } from './probes/siteMarker';
import { createVendorFeedProbe } from './probes/vendorFeed';
import {
  registerCoreStatusContributor,
  SITE_KEYS,
  type DeriveContext,
  type SiteKey,
  type StatusComponentDefinition,
  type StatusProbe,
} from './registry';
import { findVendor, hasFeed, toVendorDoc, type VendorCatalogEntry } from './vendorCatalog';

export const NOT_CONFIGURED_SENTINEL = 'not-configured';

export const CORE_GROUPS: readonly StatusGroupDef[] = [
  { slug: 'platform', name: 'Platform', order: 1 },
  { slug: 'integrations', name: 'Integrations', order: 2 },
  { slug: 'ai-model-providers', name: 'AI model providers', order: 3 },
];

export const SIGN_IN_STRATEGY_SECRETS: Readonly<Record<string, readonly string[]>> = {
  google: ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'],
  github: ['GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET'],
  apple: ['APPLE_CLIENT_ID', 'APPLE_TEAM_ID', 'APPLE_KEY_ID', 'APPLE_PRIVATE_KEY'],
};

/** A secret counts as configured when it is set and is not the placeholder the infra declares. */
export function isSecretConfigured(value: string | null | undefined): boolean {
  return typeof value === 'string' && value.trim() !== '' && value !== NOT_CONFIGURED_SENTINEL;
}

export function configuredSignInStrategies(secrets: Readonly<Record<string, string | null | undefined>>): string[] {
  return Object.entries(SIGN_IN_STRATEGY_SECRETS)
    .filter(([, names]) => names.every(name => isSecretConfigured(secrets[name])))
    .map(([strategy]) => strategy);
}

const STRATEGY_PATTERN = /^[a-z][a-z0-9-]{1,30}$/;

interface CoreSlot {
  key: string;
  name: string;
  description: string;
  order: number;
}

const ALWAYS_PRESENT: readonly CoreSlot[] = [
  { key: 'web-app', name: 'Web app', description: 'The web application and public API.', order: 100 },
  { key: 'chat', name: 'Chat', description: 'Conversations and model responses.', order: 200 },
  { key: 'realtime', name: 'Realtime updates', description: 'Live updates in the app.', order: 300 },
  { key: 'files', name: 'Files', description: 'File uploads and storage.', order: 400 },
  { key: 'agents', name: 'Agents', description: 'Agent runs and tools.', order: 500 },
  { key: 'sign-in', name: 'Sign in', description: 'Signing in to your account.', order: 600 },
];

const SITE_ROWS: Readonly<Record<SiteKey, CoreSlot>> = {
  website: { key: 'website', name: 'Website', description: 'The public website.', order: 950 },
  docs: { key: 'docs', name: 'Documentation', description: 'The documentation site.', order: 960 },
};

/** Past any strategy row, which counts up from 601. */
const EMAIL_SIGN_IN_ORDER = 650;
const SIGN_IN_PROVIDER_ORDER = 660;

const STRATEGY_LABELS: Readonly<Record<string, string>> = { google: 'Google', github: 'GitHub', apple: 'Apple' };

type Definition = StatusComponentDefinition;

function base(
  slot: Pick<CoreSlot, 'key' | 'name' | 'order'> & { description?: string },
  extra: Partial<Definition> & Pick<Definition, 'visibility' | 'monitoring' | 'group'>
): Definition {
  return {
    key: slot.key,
    publicSlug: slot.key,
    source: 'core',
    name: slot.name,
    ...(slot.description === undefined ? {} : { description: slot.description }),
    order: slot.order,
    externallyMonitored: false,
    probeKeys: [],
    ...extra,
  };
}

function vendorRow(
  key: string,
  entry: VendorCatalogEntry,
  group: string,
  order: number,
  extraProbeKeys: string[] = []
): Definition {
  const feed = hasFeed(entry);
  const vendor = toVendorDoc(entry);
  return {
    key,
    publicSlug: entry.publicSlug,
    source: 'core',
    name: entry.displayName,
    group,
    order,
    visibility: 'admin',
    monitoring: feed && vendor ? 'vendor' : 'manual',
    ...(vendor ? { vendor } : {}),
    externallyMonitored: false,
    probeKeys: feed && vendor ? [`${VENDOR_PROBE_PREFIX}${entry.key}`, ...extraProbeKeys] : extraProbeKeys,
  };
}

function probedOrManual(slot: CoreSlot, probeKeys: string[]): Definition {
  return base(slot, {
    group: 'platform',
    visibility: 'public',
    monitoring: probeKeys.length > 0 ? 'probed' : 'manual',
    probeKeys,
  });
}

function uniq(values: readonly string[]): string[] {
  return [...new Set(values)];
}

/** Rows that exist for this configuration; contributors add theirs through the registry. */
export function deriveCoreComponents(ctx: DeriveContext): StatusComponentDefinition[] {
  const rows: Definition[] = [];
  const strategies = uniq(ctx.signInStrategies).filter(strategy => STRATEGY_PATTERN.test(strategy));
  const signInProbeKeys = strategies.filter(hasDiscoveryDocument).map(oauthProbeKey);

  for (const slot of ALWAYS_PRESENT) {
    switch (slot.key) {
      case 'web-app':
        rows.push(
          base(slot, {
            group: 'platform',
            visibility: 'public',
            monitoring: 'probed',
            externallyMonitored: true,
            probeKeys: [appHealthProbe.key, serverStatusProbe.key, externalReachabilityProbe.key],
          })
        );
        break;
      case 'chat':
        rows.push(
          base(slot, {
            group: 'platform',
            visibility: 'public',
            monitoring: 'probed',
            probeKeys: [completionsHealthProbe.key],
          })
        );
        break;
      case 'realtime': {
        const probeKeys = [
          ...(ctx.selfHost ? [selfhostWsProbe.key] : []),
          ...(ctx.realtimeAlarmsProbed ? [realtimeAlarmsProbe.key] : []),
        ];
        rows.push(probedOrManual(slot, probeKeys));
        break;
      }
      case 'files':
        rows.push(probedOrManual(slot, ctx.filesProbed ? [filesStorageProbe.key] : []));
        break;
      case 'agents':
        rows.push(probedOrManual(slot, ctx.agentQueueProbed ? [agentQueueProbe.key] : []));
        break;
      case 'sign-in':
        rows.push(
          base(slot, {
            group: 'platform',
            visibility: 'public',
            monitoring: signInProbeKeys.length > 0 ? 'probed' : 'manual',
            probeKeys: signInProbeKeys,
          })
        );
        break;
      default:
        rows.push(base(slot, { group: 'platform', visibility: 'public', monitoring: 'manual' }));
    }
  }

  strategies.forEach((strategy, index) => {
    const probeKeys = hasDiscoveryDocument(strategy) ? [oauthProbeKey(strategy)] : [];
    rows.push(
      base(
        {
          key: `sign-in-${strategy}`,
          name: `Sign in with ${STRATEGY_LABELS[strategy] ?? strategy}`,
          order: 601 + index,
        },
        {
          group: 'platform',
          visibility: 'admin',
          monitoring: probeKeys.length > 0 ? 'probed' : 'manual',
          parentKey: 'sign-in',
          probeKeys,
        }
      )
    );
  });
  if (ctx.notificationsConfigured) {
    rows.push(
      base(
        { key: 'sign-in-email', name: 'Sign in with email', order: EMAIL_SIGN_IN_ORDER },
        {
          group: 'platform',
          visibility: 'admin',
          monitoring: ctx.mailProbed ? 'probed' : 'manual',
          parentKey: 'sign-in',
          probeKeys: ctx.mailProbed ? [mailTransportProbe.key] : [],
        }
      )
    );
  }

  if (ctx.signInProviderProbed) {
    rows.push(
      base(
        {
          key: SIGN_IN_PROVIDER_COMPONENT_KEY,
          name: 'Sign-in provider',
          description: 'Signing in to apps built on this platform.',
          order: SIGN_IN_PROVIDER_ORDER,
        },
        {
          group: 'platform',
          visibility: 'admin',
          monitoring: 'probed',
          parentKey: 'sign-in',
          probeKeys: [signInProviderProbe.key],
        }
      )
    );
  }

  if (ctx.mediaConfigured) {
    rows.push(
      base(
        { key: 'media', name: 'Media generation', description: 'Image and music generation.', order: 700 },
        { group: 'platform', visibility: 'admin', monitoring: 'probed' }
      )
    );
  }
  if (ctx.notificationsConfigured) {
    rows.push(
      base(
        { key: 'notifications', name: 'Notifications', description: 'Email and push notifications.', order: 800 },
        {
          group: 'platform',
          visibility: 'admin',
          monitoring: ctx.mailProbed ? 'probed' : 'manual',
          probeKeys: ctx.mailProbed ? [mailTransportProbe.key] : [],
        }
      )
    );
  }
  if (ctx.billingConfigured) {
    const payments = findVendor('payments', 'stripe');
    const paymentsVendor = payments ? toVendorDoc(payments) : null;
    rows.push(
      base(
        { key: 'billing', name: 'Billing', description: 'Subscriptions and payments.', order: 900 },
        {
          group: 'platform',
          visibility: 'admin',
          monitoring: 'manual',
          ...(paymentsVendor ? { vendor: paymentsVendor } : {}),
        }
      )
    );
  }

  for (const site of SITE_KEYS) {
    if (!ctx.probedSites.includes(site)) continue;
    rows.push(
      base(SITE_ROWS[site], {
        group: 'platform',
        visibility: 'admin',
        monitoring: 'probed',
        probeKeys: [siteProbeKey(site)],
      })
    );
  }

  uniq(ctx.integrations).forEach((name, index) => {
    const entry = findVendor('integration', name);
    if (!entry) return;
    rows.push(vendorRow(`integration-${name}`, entry, 'integrations', 1000 + index, [`integration.${name}`]));
  });

  uniq(ctx.modelBackends).forEach((backend, index) => {
    const entry = findVendor('provider', backend);
    if (!entry) return;
    const keyProbe = isKeyCheckedBackend(backend) ? [providerKeyProbeKey(backend)] : [];
    rows.push(vendorRow(`provider-${backend}`, entry, 'ai-model-providers', 2000 + index, keyProbe));
  });

  return rows;
}

export function deriveCoreProbes(ctx: DeriveContext): StatusProbe[] {
  const probes: StatusProbe[] = [appHealthProbe, serverStatusProbe, completionsHealthProbe, externalReachabilityProbe];
  if (ctx.selfHost) probes.push(selfhostWsProbe);
  if (ctx.realtimeAlarmsProbed) probes.push(realtimeAlarmsProbe);
  if (ctx.filesProbed) probes.push(filesStorageProbe);
  if (ctx.agentQueueProbed) probes.push(agentQueueProbe);
  if (ctx.mediaConfigured) probes.push(generationJobsProbe);
  if (ctx.notificationsConfigured && ctx.mailProbed) probes.push(mailTransportProbe);
  if (ctx.signInProviderProbed) probes.push(signInProviderProbe);
  for (const site of SITE_KEYS) if (ctx.probedSites.includes(site)) probes.push(createSiteMarkerProbe(site));
  for (const strategy of uniq(ctx.signInStrategies)) {
    if (STRATEGY_PATTERN.test(strategy) && hasDiscoveryDocument(strategy)) {
      probes.push(createOauthDiscoveryProbe(strategy));
    }
  }

  for (const name of uniq(ctx.integrations)) {
    const entry = findVendor('integration', name);
    if (!entry) continue;
    probes.push(createIntegrationProbe(name));
    if (hasFeed(entry)) probes.push(createVendorFeedProbe(entry, `integration-${name}`));
  }
  for (const backend of uniq(ctx.modelBackends)) {
    const entry = findVendor('provider', backend);
    if (!entry) continue;
    if (isKeyCheckedBackend(backend)) probes.push(createProviderKeyProbe(backend));
    if (hasFeed(entry)) probes.push(createVendorFeedProbe(entry, `provider-${backend}`));
  }
  return probes;
}

registerCoreStatusContributor({ id: 'core', components: deriveCoreComponents, probes: deriveCoreProbes });
