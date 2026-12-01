import type { VendorIndicator } from '@bike4mind/common/status';
import type { StatusProbe, VendorProbeResult } from '../registry';
import { hasFeed, type VendorCatalogEntry } from '../vendorCatalog';
import { parseGoogleCloudIncidents } from './parsers/googleCloudIncidents';
import { parseSlackV2 } from './parsers/slackV2';
import { parseStatuspageV2 } from './parsers/statuspageV2';
import { describeError } from './shared';

export const VENDOR_FEED_MAX_BYTES = 2 * 1024 * 1024;

/** A feed result without `indicator` carries no information about the vendor. */
export type VendorFeedResult = Omit<VendorProbeResult, 'indicator'> & { indicator?: VendorIndicator };

function parseFeed(entry: VendorCatalogEntry, body: unknown): VendorIndicator {
  switch (entry.parser) {
    case 'statuspage-v2':
      return parseStatuspageV2(body);
    case 'slack-v2':
      return parseSlackV2(body);
    case 'google-cloud-incidents':
      return parseGoogleCloudIncidents(body, entry.feedProducts);
    default:
      return 'unknown';
  }
}

/** Reads at most `max` bytes; null when the body is larger. */
async function readCapped(response: Response, max: number): Promise<string | null> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > max) {
    await response.body?.cancel().catch(() => undefined);
    return null;
  }
  const reader = response.body?.getReader();
  if (!reader) {
    const text = await response.text();
    return Buffer.byteLength(text, 'utf8') > max ? null : text;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function createVendorFeedProbe(entry: VendorCatalogEntry, componentKey: string): StatusProbe<VendorFeedResult> {
  return {
    key: `vendor.${entry.key}`,
    componentKey,
    tier: 'public',
    intervalSec: 300,
    hysteresis: { fail: 1, recover: 1 },
    failImpact: 'partial',
    async run(ctx) {
      if (!ctx.vendorFeedsEnabled) return { outcome: 'skipped', errorClass: 'feeds_disabled' };
      if (!hasFeed(entry) || !entry.feedUrl) return { outcome: 'skipped', errorClass: 'no_feed' };
      const start = ctx.nowMs();
      try {
        const response = await ctx.vendorFetch(entry.feedUrl, {
          method: 'GET',
          redirect: 'manual',
          headers: { accept: 'application/json' },
          signal: ctx.signal,
        });
        const latencyMs = ctx.nowMs() - start;
        if (response.status !== 200) {
          await response.body?.cancel().catch(() => undefined);
          return { outcome: 'fail', latencyMs, statusCode: response.status, errorClass: `http_${response.status}` };
        }
        const text = await readCapped(response, VENDOR_FEED_MAX_BYTES);
        if (text === null) return { outcome: 'fail', latencyMs, statusCode: 200, errorClass: 'too_large' };
        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch {
          return { outcome: 'fail', latencyMs, statusCode: 200, errorClass: 'parse_error' };
        }
        const indicator = parseFeed(entry, parsed);
        if (indicator === 'unknown') {
          return { outcome: 'fail', latencyMs, statusCode: 200, errorClass: 'missing_indicator', indicator };
        }
        return {
          outcome: indicator === 'none' ? 'ok' : indicator === 'minor' ? 'degraded' : 'fail',
          latencyMs,
          statusCode: 200,
          indicator,
        };
      } catch (error) {
        return { outcome: 'fail', ...describeError(error) };
      }
    },
  };
}
