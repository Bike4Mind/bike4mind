import type { VendorIndicator } from '@bike4mind/common/status';

const INDICATORS: ReadonlySet<string> = new Set(['none', 'minor', 'major', 'critical']);

/** Reads `status.indicator` from a Statuspage summary or status document. */
export function parseStatuspageV2(body: unknown): VendorIndicator {
  if (typeof body !== 'object' || body === null) return 'unknown';
  const status = (body as { status?: unknown }).status;
  if (typeof status !== 'object' || status === null) return 'unknown';
  const indicator = (status as { indicator?: unknown }).indicator;
  return typeof indicator === 'string' && INDICATORS.has(indicator) ? (indicator as VendorIndicator) : 'unknown';
}
