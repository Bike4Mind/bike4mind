import type { VendorIndicator } from '@bike4mind/common/status';

interface GoogleIncident {
  end?: unknown;
  status_impact?: unknown;
  affected_products?: unknown;
}

function touches(incident: GoogleIncident, titles: readonly string[] | undefined): boolean {
  if (!titles || titles.length === 0) return true;
  if (!Array.isArray(incident.affected_products)) return false;
  return incident.affected_products.some(
    product => typeof product?.title === 'string' && titles.includes(product.title)
  );
}

/** Ongoing incidents only (no `end`); an outage is major, a disruption minor. */
export function parseGoogleCloudIncidents(body: unknown, productTitles?: readonly string[]): VendorIndicator {
  if (!Array.isArray(body)) return 'unknown';
  let worst: VendorIndicator = 'none';
  for (const incident of body as GoogleIncident[]) {
    if (typeof incident !== 'object' || incident === null) continue;
    if (incident.end !== undefined && incident.end !== null) continue;
    if (!touches(incident, productTitles)) continue;
    if (incident.status_impact === 'SERVICE_OUTAGE') return 'major';
    if (incident.status_impact === 'SERVICE_DISRUPTION') worst = 'minor';
  }
  return worst;
}
