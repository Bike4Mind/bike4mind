import type {
  ComponentImpact,
  ComponentState,
  DisplayState,
  IncidentStatus,
  OverallImpact,
  ProductHosting,
  ProductMonitoring,
} from '@bike4mind/common/status';
import type { AdminStatusTone } from '@client/app/utils/themes/admin';
import type { StatusComponentRow, StatusIncident, StatusProbe, StatusProduct } from '@client/app/hooks/data/statusPage';

export const INCIDENT_STATUS_LABELS: Record<IncidentStatus, string> = {
  investigating: 'Investigating',
  identified: 'Identified',
  monitoring: 'Monitoring',
  resolved: 'Resolved',
  scheduled: 'Scheduled',
  completed: 'Completed',
  cancelled: 'Cancelled',
};

export const INCIDENT_STATUS_TONES: Record<IncidentStatus, AdminStatusTone> = {
  investigating: 'bad',
  identified: 'warn',
  monitoring: 'info',
  resolved: 'good',
  scheduled: 'info',
  completed: 'good',
  cancelled: 'neutral',
};

export const IMPACT_LABELS: Record<OverallImpact, string> = {
  none: 'None',
  minor: 'Minor',
  major: 'Major',
  critical: 'Critical',
};

export const IMPACT_TONES: Record<OverallImpact, AdminStatusTone> = {
  none: 'neutral',
  minor: 'warn',
  major: 'bad',
  critical: 'bad',
};

export const COMPONENT_IMPACT_LABELS: Record<ComponentImpact, string> = {
  degraded: 'Degraded',
  partial_outage: 'Partial outage',
  major_outage: 'Major outage',
};

export const DISPLAY_STATE_LABELS: Record<DisplayState, string> = {
  operational: 'Operational',
  degraded: 'Degraded',
  partial_outage: 'Partial outage',
  major_outage: 'Major outage',
  unknown: 'Unknown',
};

export const DISPLAY_STATE_TONES: Record<DisplayState, AdminStatusTone> = {
  operational: 'good',
  degraded: 'warn',
  partial_outage: 'bad',
  major_outage: 'bad',
  unknown: 'neutral',
};

export const AUTHORABLE_STATUSES = ['investigating', 'identified', 'monitoring'] as const;
export type AuthorableStatus = (typeof AUTHORABLE_STATUSES)[number];

export const PIN_STATES: readonly ComponentState[] = ['degraded', 'partial_outage', 'major_outage', 'operational'];

export type IncidentLifecycle = 'draft' | 'open' | 'closed' | 'retracted';

const CLOSED_STATUSES: readonly IncidentStatus[] = ['resolved', 'completed', 'cancelled'];

export function incidentLifecycle(
  incident: Pick<StatusIncident, 'retracted' | 'published' | 'status'>
): IncidentLifecycle {
  if (incident.retracted) return 'retracted';
  if (!incident.published) return 'draft';
  return CLOSED_STATUSES.includes(incident.status) ? 'closed' : 'open';
}

export function incidentStateChip(incident: Pick<StatusIncident, 'retracted' | 'published' | 'status'>): {
  label: string;
  tone: AdminStatusTone;
} {
  const lifecycle = incidentLifecycle(incident);
  if (lifecycle === 'retracted') return { label: 'Retracted', tone: 'neutral' };
  if (lifecycle === 'draft') return { label: 'Draft', tone: 'neutral' };
  return { label: INCIDENT_STATUS_LABELS[incident.status], tone: INCIDENT_STATUS_TONES[incident.status] };
}

const STATE_RANK: Record<DisplayState, number> = {
  operational: 0,
  unknown: 1,
  degraded: 2,
  partial_outage: 3,
  major_outage: 4,
};

/** The worst state any of the component's probes reports, or null for a component with no probes. */
export function probedState(component: Pick<StatusComponentRow, 'probes'>): DisplayState | null {
  return component.probes.reduce<DisplayState | null>(
    (worst, probe) => (worst === null || STATE_RANK[probe.state] > STATE_RANK[worst] ? probe.state : worst),
    null
  );
}

/** Wording for a probe's last error class; any class missing here shows as its raw key. */
export const PROBE_ERROR_CLASS_LABELS: Record<string, string> = {
  key_rejected: 'Key rejected',
  rate_limited: 'Rate limited',
  vendor_error: 'Provider error',
  not_configured: 'Not configured',
  not_authorized: 'Not authorized',
};

/** Names the component's worst non-operational probe and why, or null when every probe is operational. */
export function probeIssue(component: Pick<StatusComponentRow, 'probes'>): string | null {
  const worst = component.probes.reduce<StatusProbe | null>(
    (found, probe) =>
      probe.state !== 'operational' && (found === null || STATE_RANK[probe.state] > STATE_RANK[found.state])
        ? probe
        : found,
    null
  );
  if (!worst) return null;
  const reason = worst.lastErrorClass
    ? (PROBE_ERROR_CLASS_LABELS[worst.lastErrorClass] ?? worst.lastErrorClass)
    : DISPLAY_STATE_LABELS[worst.state];
  return `${worst.probeKey}: ${reason}`;
}

export const PIN_DURATIONS = [
  { value: '60', label: '1 hour' },
  { value: '240', label: '4 hours' },
  { value: '1440', label: '24 hours' },
  { value: '10080', label: '7 days' },
] as const;

export const PRODUCT_HOSTING_LABELS: Record<ProductHosting, string> = {
  hub: 'This deployment',
  external: 'Hosted elsewhere',
};

export const PRODUCT_MONITORING_LABELS: Record<ProductMonitoring, string> = {
  contract: 'Status endpoint',
  static: 'Page check',
  alias: 'Alias of another check',
  derived: 'Derived from components',
  manual: 'Manual',
};

/** Mirrors `needsEgress` in server/admin/statusPage/products.ts: such a product cannot publish until a full admin sets egress. */
export const needsEgress = (product: Pick<StatusProduct, 'hosting' | 'monitoring' | 'egress'>): boolean =>
  product.hosting === 'external' &&
  (product.monitoring === 'contract' || product.monitoring === 'static') &&
  !product.egress;

/** Mirrors `lacksDependency` in server/admin/statusPage/products.ts: such a product cannot be saved or published. */
export const lacksDependency = (product: Pick<StatusProduct, 'hosting' | 'monitoring' | 'dependsOn'>): boolean =>
  product.hosting === 'hub' && product.monitoring === 'derived' && (product.dependsOn ?? []).length === 0;

export function productStateChip(product: Pick<StatusProduct, 'lifecycle' | 'retiredAt'>): {
  label: string;
  tone: AdminStatusTone;
} {
  if (product.retiredAt) return { label: 'Retired', tone: 'neutral' };
  return product.lifecycle === 'published' ? { label: 'Published', tone: 'good' } : { label: 'Pending', tone: 'info' };
}

/** Rules of the connected-app health alerts (server-utils sideApps/health/rules.ts). */
export const ALERT_RULE_LABELS: Record<string, string> = { failing: 'Failing', silent: 'Silent' };

export const PROBE_OUTCOME_CHIPS: Record<string, { label: string; tone: AdminStatusTone }> = {
  ok: { label: 'Passed', tone: 'good' },
  degraded: { label: 'Degraded', tone: 'warn' },
  fail: { label: 'Failed', tone: 'bad' },
  skipped: { label: 'Skipped', tone: 'neutral' },
};

/** A suppression lasts at most 24 hours (MAX_SUPPRESSION_MINUTES on the server). */
export const SUPPRESS_DURATIONS = PIN_DURATIONS.filter(option => Number(option.value) <= 1440);
