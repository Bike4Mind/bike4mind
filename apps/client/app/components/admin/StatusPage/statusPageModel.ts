import { useEffect, useState } from 'react';
import { hasAdminPermission, isFullAdmin } from '@bike4mind/common';
import { worstState, type DisplayState, type IncidentStatus } from '@bike4mind/common/status';
import { useUser } from '@client/app/contexts/UserContext';
import type { AdminStatusTone } from '@client/app/utils/themes/admin';
import type { StatusComponentRow, StatusIncidentRow, StatusOverrideRow } from '@client/app/hooks/data/adminStatusPage';

export const FULL_ADMIN_REASON = 'Only full administrators can do this';
export const SECURITY_INCIDENT_REASON = 'Only full administrators can change a security-classified incident';

/** `status:manage` writes, full-admin writes and the audit read, as the signed-in admin holds them. */
export function useStatusPermissions() {
  const { currentUser } = useUser();
  return {
    canManage: hasAdminPermission(currentUser, 'status:manage'),
    isFull: isFullAdmin(currentUser),
    canReadAudit: hasAdminPermission(currentUser, 'support:read'),
  };
}

export type StatusDisplay = DisplayState | 'not_monitored';

export const STATE_LABELS: Record<StatusDisplay, string> = {
  operational: 'Operational',
  degraded: 'Degraded',
  partial_outage: 'Partial outage',
  major_outage: 'Major outage',
  unknown: 'Unknown',
  not_monitored: 'Not monitored',
};

export const STATE_TONES: Record<StatusDisplay, AdminStatusTone> = {
  operational: 'good',
  degraded: 'warn',
  partial_outage: 'bad',
  major_outage: 'bad',
  unknown: 'neutral',
  not_monitored: 'neutral',
};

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
  monitoring: 'warn',
  resolved: 'good',
  scheduled: 'info',
  completed: 'good',
  cancelled: 'neutral',
};

/** The worst state over a component's probes; a manual row, or one with no probe yet, is not monitored. */
export function automaticState(component: StatusComponentRow): StatusDisplay {
  if (component.monitoring === 'manual' || component.probes.length === 0) return 'not_monitored';
  return worstState(component.probes.map(probe => probe.state));
}

export function activeOverride(
  component: Pick<StatusComponentRow, 'overrides'>,
  now: number = Date.now()
): StatusOverrideRow | undefined {
  return component.overrides.find(
    override => !override.clearedAt && Date.parse(override.from) <= now && Date.parse(override.to) > now
  );
}

/** What the component shows once a pin is applied; a suppression keeps the automatic state. */
export function effectiveState(component: StatusComponentRow, now?: number): StatusDisplay {
  const override = activeOverride(component, now);
  return override?.kind === 'pin' && override.state ? override.state : automaticState(component);
}

export const isImpaired = (state: StatusDisplay) =>
  state === 'degraded' || state === 'partial_outage' || state === 'major_outage';

export const isDraft = (incident: Pick<StatusIncidentRow, 'published' | 'retracted'>) =>
  !incident.published && !incident.retracted;

export const incidentIsOpen = (incident: Pick<StatusIncidentRow, 'status' | 'published' | 'retracted'>) =>
  incident.published && !incident.retracted && ['investigating', 'identified', 'monitoring'].includes(incident.status);

const MINUTE = 60_000;

/** "3 min ago", "2 h ago", "4 d ago"; a missing time is a dash. */
export function relativeTime(iso: string | null | undefined, now: number = Date.now()): string {
  if (!iso) return '-';
  const ms = now - Date.parse(iso);
  if (!Number.isFinite(ms)) return '-';
  const minutes = Math.max(0, Math.round(ms / MINUTE));
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.round(hours / 24)} d ago`;
}

export const formatStamp = (iso: string | null | undefined): string => (iso ? new Date(iso).toLocaleString() : '-');

/** The value a datetime-local input holds, in the admin's local zone. */
export const toLocalInput = (date: Date): string => {
  const shifted = new Date(date.getTime() - date.getTimezoneOffset() * MINUTE);
  return shifted.toISOString().slice(0, 16);
};

/** An empty or unparsable datetime-local value is undefined. */
export const fromLocalInput = (value: string): string | undefined => {
  if (!value) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
};

/** Mirrors the server's windows for correcting an update and reopening an incident (server-utils status/incidents). */
export const CORRECTION_WINDOW_MS = 15 * 60 * 1000;
export const REOPEN_WINDOW_MS = 24 * 60 * 60 * 1000;

export function durationLabel(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  if (minutes < 1) return 'under a minute';
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
}

/** The current time, refreshed on an interval so a time window closes while a panel stays open. */
export function useNow(intervalMs = 15_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
  return now;
}
