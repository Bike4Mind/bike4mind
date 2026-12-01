import type { VendorIndicator } from '@bike4mind/common/status';

interface SlackIncident {
  type?: unknown;
}

/** An outage is major, an incident is minor, a notice alone is not an impact. */
export function parseSlackV2(body: unknown): VendorIndicator {
  if (typeof body !== 'object' || body === null) return 'unknown';
  const { status, active_incidents: active } = body as { status?: unknown; active_incidents?: unknown };
  if (typeof status !== 'string' || !Array.isArray(active)) return 'unknown';

  if (status !== 'ok' && status !== 'active') return 'unknown';

  const types = new Set((active as SlackIncident[]).map(incident => incident?.type));
  if (types.has('outage')) return 'major';
  if (types.has('incident')) return 'minor';
  if (status === 'ok' || types.size > 0) return 'none';
  return 'minor';
}
