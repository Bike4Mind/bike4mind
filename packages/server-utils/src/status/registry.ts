import {
  PUBLIC_SLUG_PATTERN,
  validatePublicText,
  type ComponentMonitoring,
  type StatusComponentDoc,
  type StatusVendorDoc,
  type VendorIndicator,
} from '@bike4mind/common/status';

export type ProbeOutcome = 'ok' | 'degraded' | 'fail' | 'skipped';
export type ProbeTier = 'public' | 'admin';
export type ProbeFailImpact = 'major' | 'partial';

export interface ProbeResult {
  outcome: ProbeOutcome;
  latencyMs?: number;
  statusCode?: number;
  errorClass?: string;
  /** At most 500 characters, never a response body. */
  errorDetail?: string;
}

/** A feed probe reports the vendor's own indicator, which hysteresis stores as the probe state. */
export type VendorProbeResult = ProbeResult & { indicator: VendorIndicator };

export interface ProbeHysteresis {
  fail: number;
  recover: number;
}

export type ServerStatusValue = 'live' | 'maintenance' | 'offline';

export interface IntegrationHealthRow {
  id: string;
  status: 'healthy' | 'degraded' | 'unhealthy';
  configMissing: boolean;
  latencyMs: number;
  statusCode: number | null;
  error: string | null;
  checkedAt: Date;
}

export interface ExternalCheckFile {
  schemaVersion?: number;
  seq?: number;
  state?: string;
  since?: string;
  checkedAt?: string;
}

export interface SesAccountState {
  sendingEnabled?: boolean;
  /** SES account enforcement: HEALTHY, PROBATION or SHUTDOWN. */
  enforcementStatus?: string;
}

/** The mail backend this process knows it sends through, as closures so no credential reaches a probe; null when unknown or incomplete. */
export type MailProbeTarget =
  | { kind: 'smtp'; verify: (signal?: AbortSignal) => Promise<void> }
  | { kind: 'ses'; account: (signal?: AbortSignal) => Promise<SesAccountState> };

/** Finished generation jobs in a window; failures are the platform's, never the requester's. */
export interface GenerationJobCounts {
  succeeded: number;
  failed: number;
  /** How many different requesters the failures came from; never who. */
  failedUsers: number;
}

/** Lists one prefix of the files bucket; reads no object. */
export interface FilesProbeTarget {
  list: (signal?: AbortSignal) => Promise<void>;
}

export interface AgentQueueDepth {
  /** Messages waiting for a consumer; null when the queue did not report it. */
  waiting: number | null;
}

export interface AgentQueueProbeTarget {
  depth: (signal?: AbortSignal) => Promise<AgentQueueDepth>;
}

export interface AlarmStateRow {
  /** OK, ALARM or INSUFFICIENT_DATA. */
  state: string;
}

export interface AlarmProbeTarget {
  /** One row per configured alarm that exists. */
  states: (signal?: AbortSignal) => Promise<AlarmStateRow[]>;
}

/** Runs one backend's key check with the key held in this closure; null when no key is configured. */
export interface ProviderKeyProbeTarget {
  check: (backend: string, signal?: AbortSignal) => Promise<{ status: number } | null>;
}

export const SITE_KEYS = ['website', 'docs'] as const;
export type SiteKey = (typeof SITE_KEYS)[number];

/** A public site page and the text it must contain. */
export interface SiteProbeTarget {
  url: string;
  marker: string;
}

/** Everything a probe needs from its environment; the tick fills it. */
export interface ProbeContext {
  /** Aborts a hung probe; every fetch receives it. */
  signal?: AbortSignal;
  fetch: typeof fetch;
  /** Address-checked fetch with redirects off, for vendor feeds. */
  vendorFetch: typeof fetch;
  nowMs: () => number;
  sleep: (ms: number) => Promise<void>;
  appHealthUrl: string | null;
  chatCompletionBaseUrl: string | null;
  wsGatewayHealthUrl: string | null;
  serverStatus: ServerStatusValue | null;
  vendorFeedsEnabled: boolean;
  integrationHealth: {
    latest: (name: string) => Promise<IntegrationHealthRow | null>;
    lastSeenRowId: (name: string) => string | null;
  };
  external: ExternalCheckFile | null;
  mail: MailProbeTarget | null;
  generationJobs: { counts: (windowMs: number, nowMs: number) => Promise<GenerationJobCounts> } | null;
  files: FilesProbeTarget | null;
  agentQueue: AgentQueueProbeTarget | null;
  realtimeAlarms: AlarmProbeTarget | null;
  sites: Readonly<Record<SiteKey, SiteProbeTarget | null>>;
  /** The app's own /.well-known/openid-configuration; null where the app does not act as a sign-in provider. */
  oidcDiscoveryUrl: string | null;
  providerKeys: ProviderKeyProbeTarget | null;
}

export interface StatusProbe<R extends ProbeResult = ProbeResult> {
  key: string;
  componentKey: string;
  tier: ProbeTier;
  intervalSec: number;
  hysteresis: ProbeHysteresis;
  failImpact: ProbeFailImpact;
  /** A skip means the target is not set up, so the stored state resets to unknown instead of holding. */
  skipMeansUnconfigured?: boolean;
  run: (ctx: ProbeContext) => Promise<R>;
}

/** Configuration only; nothing here is read from the network or the database. */
export interface DeriveContext {
  selfHost: boolean;
  /** Strategies whose secrets are set, e.g. google, github, apple. */
  signInStrategies: readonly string[];
  /** Integration catalog keys users can connect. */
  integrations: readonly string[];
  /** Backends of enabled, user-visible models. */
  modelBackends: readonly string[];
  billingConfigured: boolean;
  mediaConfigured: boolean;
  notificationsConfigured: boolean;
  /** The mail probe will run, so the rows it feeds are probed. */
  mailProbed: boolean;
  /** The stage handed the tick a files bucket to list. */
  filesProbed: boolean;
  /** The stage handed the tick the agent continuation queue. */
  agentQueueProbed: boolean;
  /** The stage handed the tick realtime alarms to read. */
  realtimeAlarmsProbed: boolean;
  /** Sites with both an address and a marker configured; each gets a probed row. */
  probedSites: readonly SiteKey[];
  /** The app serves its own OIDC discovery document, so products can sign users in through it. */
  signInProviderProbed: boolean;
}

export type StatusComponentDefinition = Omit<StatusComponentDoc, 'createdAt' | 'updatedAt' | 'retiredAt'>;

export interface ContributedComponentDefinition {
  key: string;
  publicSlug: string;
  name: string;
  description?: string;
  group: string;
  order?: number;
  monitoring: ComponentMonitoring;
  vendor?: StatusVendorDoc;
  probeKeys?: string[];
  hysteresis?: { fail: number; recover: number };
  parentKey?: string;
}

export interface StatusContributor {
  id: string;
  components: (ctx: DeriveContext) => ContributedComponentDefinition[];
  probes: (ctx: DeriveContext) => StatusProbe[];
}

export interface CoreStatusContributor {
  id: string;
  components: (ctx: DeriveContext) => StatusComponentDefinition[];
  probes: (ctx: DeriveContext) => StatusProbe[];
}

export interface RejectedDefinition {
  contributorId: string;
  key: string;
  reason: string;
}

export interface CollectedStatusDefinitions {
  components: StatusComponentDefinition[];
  probes: StatusProbe[];
  rejected: RejectedDefinition[];
}

const CONTRIBUTOR_ID_PATTERN = /^[a-z][a-z0-9-]{1,39}$/;
const COMPONENT_KEY_PATTERN = /^[a-z][a-z0-9-]{1,63}$/;
const PROBE_KEY_PATTERN = /^[a-z][a-z0-9.-]{1,79}$/;
export const CORE_CONTRIBUTOR_ID = 'core';

type Registered = { trusted: boolean; contributor: StatusContributor | CoreStatusContributor };

const registered: Registered[] = [];

function add(contributor: StatusContributor | CoreStatusContributor, trusted: boolean): void {
  if (!CONTRIBUTOR_ID_PATTERN.test(contributor.id)) throw new Error('Invalid status contributor id');
  if (trusted !== (contributor.id === CORE_CONTRIBUTOR_ID)) {
    throw new Error('The core contributor id is reserved');
  }
  const existing = registered.findIndex(entry => entry.contributor.id === contributor.id);
  if (existing !== -1 && trusted) {
    registered[existing] = { trusted, contributor };
    return;
  }
  if (existing !== -1) {
    throw new Error(`Status contributor "${contributor.id}" is already registered`);
  }
  registered.push({ trusted, contributor });
}

export function registerStatusContributor(contributor: StatusContributor): void {
  add(contributor, false);
}

export function registerCoreStatusContributor(contributor: CoreStatusContributor): void {
  add(contributor, true);
}

/** Drops every contributor except core. */
export function resetStatusContributorsForTest(): void {
  for (let i = registered.length - 1; i >= 0; i--) {
    if (!registered[i].trusted) registered.splice(i, 1);
  }
}

function textIssue(field: 'label' | 'componentDescription', value: string): string | null {
  const result = validatePublicText(field, value, { linkHosts: [] });
  return result.ok && result.unacknowledged.length === 0 ? null : `${field}_text_policy`;
}

function containsToken(slug: string, token: string): boolean {
  return token.length > 0 && slug.toLowerCase().includes(token.toLowerCase());
}

const MONITORING_VALUES: readonly string[] = ['probed', 'manual', 'vendor'];

export function validateContributedDefinition(
  contributorId: string,
  def: ContributedComponentDefinition
): string | null {
  if (typeof def !== 'object' || def === null) return 'invalid_definition';
  if (typeof def.key !== 'string' || !COMPONENT_KEY_PATTERN.test(def.key)) return 'invalid_key';
  if (typeof def.publicSlug !== 'string' || !PUBLIC_SLUG_PATTERN.test(def.publicSlug)) return 'invalid_slug';
  if (containsToken(def.publicSlug, contributorId) || containsToken(def.publicSlug, def.key)) {
    return 'slug_names_internal_identifier';
  }
  if (typeof def.name !== 'string') return 'invalid_name';
  if (def.description !== undefined && typeof def.description !== 'string') return 'invalid_description';
  if (typeof def.group !== 'string' || def.group === '') return 'invalid_group';
  if (typeof def.monitoring !== 'string' || !MONITORING_VALUES.includes(def.monitoring)) return 'invalid_monitoring';
  // A vendor row reads only a core feed probe, and a contributor cannot register one.
  if (def.monitoring === 'vendor') return 'unsupported_monitoring';
  if (def.order !== undefined && (typeof def.order !== 'number' || !Number.isFinite(def.order))) return 'invalid_order';
  if (
    def.probeKeys !== undefined &&
    (!Array.isArray(def.probeKeys) || def.probeKeys.some(k => typeof k !== 'string'))
  ) {
    return 'invalid_probe_keys';
  }
  if (def.hysteresis !== undefined && !validHysteresis(def.hysteresis)) return 'invalid_hysteresis';
  if (
    def.parentKey !== undefined &&
    (typeof def.parentKey !== 'string' || !COMPONENT_KEY_PATTERN.test(def.parentKey))
  ) {
    return 'invalid_parent_key';
  }
  if (def.vendor !== undefined) {
    const vendor = def.vendor as Partial<StatusVendorDoc> | null;
    if (typeof vendor !== 'object' || vendor === null) return 'invalid_vendor';
    if (vendor.publicNaming === true) return 'public_naming_refused';
    if (
      typeof vendor.key !== 'string' ||
      typeof vendor.displayName !== 'string' ||
      typeof vendor.statusPageUrl !== 'string'
    ) {
      return 'invalid_vendor';
    }
  }
  const nameIssue = textIssue('label', def.name);
  if (nameIssue) return nameIssue;
  if (def.description !== undefined) return textIssue('componentDescription', def.description);
  return null;
}

function isIntInRange(value: unknown, min: number, max: number): boolean {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

function validHysteresis(value: unknown): boolean {
  const h = value as { fail?: unknown; recover?: unknown } | null;
  return typeof h === 'object' && h !== null && isIntInRange(h.fail, 1, 10) && isIntInRange(h.recover, 1, 20);
}

const CORE_PROBE_NAMESPACES = [
  'app.',
  'completions.',
  'server.',
  'realtime.',
  'integration.',
  'vendor.',
  'external.',
  'mail.',
  'oauth.',
  'jobs.',
  'storage.',
  'queue.',
  'alarm.',
  'site.',
];

export function validateContributedProbe(probe: StatusProbe, ownComponentKeys: ReadonlySet<string>): string | null {
  if (typeof probe !== 'object' || probe === null) return 'invalid_probe';
  if (typeof probe.key !== 'string' || !PROBE_KEY_PATTERN.test(probe.key)) return 'invalid_probe_key';
  if (CORE_PROBE_NAMESPACES.some(prefix => probe.key.startsWith(prefix))) return 'reserved_probe_key';
  if (typeof probe.componentKey !== 'string' || !ownComponentKeys.has(probe.componentKey)) return 'unknown_component';
  if (probe.tier !== 'public' && probe.tier !== 'admin') return 'invalid_tier';
  if (probe.failImpact !== 'major' && probe.failImpact !== 'partial') return 'invalid_fail_impact';
  if (!Number.isInteger(probe.intervalSec) || probe.intervalSec <= 0) return 'invalid_interval';
  if (!validHysteresis(probe.hysteresis)) return 'invalid_hysteresis';
  if (typeof probe.run !== 'function') return 'invalid_run';
  return null;
}

function normalizeContributed(contributorId: string, def: ContributedComponentDefinition): StatusComponentDefinition {
  return {
    key: def.key,
    publicSlug: def.publicSlug,
    source: 'contributed',
    contributorId,
    name: def.name,
    ...(def.description === undefined ? {} : { description: def.description }),
    group: def.group,
    order: def.order ?? 1000,
    visibility: 'admin',
    monitoring: def.monitoring,
    ...(def.vendor ? { vendor: { ...def.vendor, publicNaming: false } } : {}),
    externallyMonitored: false,
    probeKeys: def.probeKeys ?? [],
    ...(def.hysteresis ? { hysteresis: def.hysteresis } : {}),
    ...(def.parentKey ? { parentKey: def.parentKey } : {}),
  };
}

/** Core first, then contributors in registration order; a later duplicate key or slug is rejected. */
export function collectStatusDefinitions(ctx: DeriveContext): CollectedStatusDefinitions {
  const components: StatusComponentDefinition[] = [];
  const probes: StatusProbe[] = [];
  const rejected: RejectedDefinition[] = [];
  const keys = new Set<string>();
  const slugs = new Set<string>();
  const probeKeys = new Set<string>();

  const ordered = [...registered].sort((a, b) => Number(b.trusted) - Number(a.trusted));
  for (const { trusted, contributor } of ordered) {
    const localComponents: StatusComponentDefinition[] = [];
    const localProbes: StatusProbe[] = [];
    const localRejected: RejectedDefinition[] = [];
    const localKeys = new Set<string>();
    const localSlugs = new Set<string>();
    const localProbeKeys = new Set<string>();
    try {
      const rawComponents = contributor.components(ctx) as unknown;
      const rawProbes = contributor.probes(ctx) as unknown;
      if (!Array.isArray(rawComponents) || !Array.isArray(rawProbes)) throw new Error('not an array');

      const acceptedKeys = new Set<string>();
      for (const raw of rawComponents as (ContributedComponentDefinition | StatusComponentDefinition)[]) {
        let definition: StatusComponentDefinition;
        if (trusted) {
          definition = raw as StatusComponentDefinition;
        } else {
          const contributed = raw as ContributedComponentDefinition;
          const issue = validateContributedDefinition(contributor.id, contributed);
          if (issue) {
            const key = typeof contributed?.key === 'string' ? contributed.key : '*';
            localRejected.push({ contributorId: contributor.id, key, reason: issue });
            continue;
          }
          definition = normalizeContributed(contributor.id, contributed);
        }
        if (keys.has(definition.key) || localKeys.has(definition.key)) {
          localRejected.push({ contributorId: contributor.id, key: definition.key, reason: 'duplicate_key' });
          continue;
        }
        if (slugs.has(definition.publicSlug) || localSlugs.has(definition.publicSlug)) {
          localRejected.push({ contributorId: contributor.id, key: definition.key, reason: 'duplicate_slug' });
          continue;
        }
        localKeys.add(definition.key);
        localSlugs.add(definition.publicSlug);
        acceptedKeys.add(definition.key);
        localComponents.push(definition);
      }

      for (const probe of rawProbes as StatusProbe[]) {
        const issue = trusted ? null : validateContributedProbe(probe, acceptedKeys);
        const key = typeof probe?.key === 'string' ? probe.key : '*';
        if (issue) {
          localRejected.push({ contributorId: contributor.id, key, reason: issue });
          continue;
        }
        if (probeKeys.has(probe.key) || localProbeKeys.has(probe.key)) {
          localRejected.push({ contributorId: contributor.id, key, reason: 'duplicate_probe_key' });
          continue;
        }
        if (trusted && !acceptedKeys.has(probe.componentKey)) {
          localRejected.push({ contributorId: contributor.id, key, reason: 'unknown_component' });
          continue;
        }
        localProbeKeys.add(probe.key);
        localProbes.push(probe);
      }
    } catch {
      rejected.push({ contributorId: contributor.id, key: '*', reason: 'contributor_error' });
      continue;
    }
    localKeys.forEach(k => keys.add(k));
    localSlugs.forEach(k => slugs.add(k));
    localProbeKeys.forEach(k => probeKeys.add(k));
    components.push(...localComponents);
    probes.push(...localProbes);
    rejected.push(...localRejected);
  }
  return { components, probes, rejected };
}
