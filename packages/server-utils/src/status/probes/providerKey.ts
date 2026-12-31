import type { ProbeResult, StatusProbe } from '../registry';
import { isAccessDenied, networkErrorClass } from './shared';

export const PROVIDER_KEY_DEGRADED_LATENCY_MS = 3_000;

export interface ProviderKeyCheck {
  url: string;
  headers: (key: string) => Record<string, string>;
  /** Statuses besides 401/403 the vendor uses for a bad key. */
  keyRejectedStatuses?: readonly number[];
}

/**
 * One free, authenticated read per vendor (a model list or credit balance), so a check spends nothing.
 * The key always travels in a header, never the query string, so it cannot surface in a URL or error.
 */
export const PROVIDER_KEY_CHECKS: Readonly<Record<string, ProviderKeyCheck>> = {
  openai: { url: 'https://api.openai.com/v1/models', headers: key => ({ authorization: `Bearer ${key}` }) },
  anthropic: {
    url: 'https://api.anthropic.com/v1/models',
    headers: key => ({ 'x-api-key': key, 'anthropic-version': '2023-06-01' }),
  },
  gemini: {
    url: 'https://generativelanguage.googleapis.com/v1beta/models',
    headers: key => ({ 'x-goog-api-key': key }),
  },
  xai: { url: 'https://api.x.ai/v1/models', headers: key => ({ authorization: `Bearer ${key}` }) },
  kimi: { url: 'https://api.moonshot.ai/v1/models', headers: key => ({ authorization: `Bearer ${key}` }) },
  deepseek: { url: 'https://api.deepseek.com/models', headers: key => ({ authorization: `Bearer ${key}` }) },
  subq: { url: 'https://api.subq.ai/v1/models', headers: key => ({ authorization: `Bearer ${key}` }) },
  // BFL answers 403 for an unknown key and 422 for a malformed one.
  bfl: { url: 'https://api.bfl.ai/v1/credits', headers: key => ({ 'x-key': key }), keyRejectedStatuses: [422] },
};

/** Bedrock has no key; its check is a control-plane read under the process role. */
export const KEY_CHECKED_BACKENDS: readonly string[] = [...Object.keys(PROVIDER_KEY_CHECKS), 'bedrock'];

export function isKeyCheckedBackend(backend: string): boolean {
  return KEY_CHECKED_BACKENDS.includes(backend);
}

export function providerKeyProbeKey(backend: string): string {
  return `provider.${backend}`;
}

function classifyStatus(status: number): Pick<ProbeResult, 'outcome' | 'errorClass' | 'errorDetail'> {
  if (status === 401 || status === 403) {
    return { outcome: 'fail', errorClass: 'key_rejected', errorDetail: 'The provider rejected the API key' };
  }
  if (status === 429) {
    return { outcome: 'degraded', errorClass: 'rate_limited', errorDetail: 'The provider is rate limiting the key' };
  }
  // A vendor-side error says nothing about the key, so it does not read as a failed key.
  if (status >= 500) {
    return { outcome: 'degraded', errorClass: `http_${status}`, errorDetail: 'The provider returned a server error' };
  }
  return { outcome: 'fail', errorClass: `http_${status}`, errorDetail: 'The provider refused the key check' };
}

// AWS answers bad or expired credentials with a 403 too, so these are matched by name before the
// generic 403 not-authorized skip in isAccessDenied.
const SDK_REJECTED_CREDENTIAL_ERRORS = new Set([
  'UnrecognizedClientException',
  'InvalidSignatureException',
  'ExpiredTokenException',
  'InvalidClientTokenId',
]);
const SDK_THROTTLED_ERRORS = new Set(['ThrottlingException', 'TooManyRequestsException']);
const SDK_VENDOR_ERRORS = new Set(['ServiceUnavailableException', 'InternalServerException']);

function classifySdkError(error: unknown): Pick<ProbeResult, 'outcome' | 'errorClass' | 'errorDetail'> | null {
  const name = (error as { name?: unknown } | null)?.name;
  if (typeof name !== 'string') return null;
  if (SDK_REJECTED_CREDENTIAL_ERRORS.has(name)) return classifyStatus(401);
  if (SDK_THROTTLED_ERRORS.has(name)) return classifyStatus(429);
  if (SDK_VENDOR_ERRORS.has(name)) {
    return { outcome: 'degraded', errorClass: 'vendor_error', errorDetail: 'The provider returned a server error' };
  }
  return null;
}

/** Checks the configured key for one model backend; the key stays in the environment's closure. */
export function createProviderKeyProbe(backend: string): StatusProbe {
  return {
    key: providerKeyProbeKey(backend),
    componentKey: `provider-${backend}`,
    tier: 'admin',
    intervalSec: 240,
    hysteresis: { fail: 2, recover: 2 },
    failImpact: 'partial',
    skipMeansUnconfigured: true,
    async run(ctx) {
      if (!ctx.providerKeys) return { outcome: 'skipped', errorClass: 'not_configured' };
      const start = ctx.nowMs();
      let response: { status: number } | null;
      try {
        response = await ctx.providerKeys.check(backend, ctx.signal);
      } catch (error) {
        const sdkResult = classifySdkError(error);
        if (sdkResult) return { ...sdkResult, latencyMs: ctx.nowMs() - start };
        if (isAccessDenied(error)) return { outcome: 'skipped', errorClass: 'not_authorized' };
        const errorClass = networkErrorClass(error);
        return {
          outcome: 'degraded',
          latencyMs: ctx.nowMs() - start,
          errorClass,
          errorDetail:
            errorClass === 'timeout' ? 'The provider did not answer in time' : 'The provider could not be reached',
        };
      }
      if (!response) return { outcome: 'skipped', errorClass: 'not_configured' };
      const latencyMs = ctx.nowMs() - start;
      if (response.status >= 200 && response.status < 300) {
        return {
          outcome: latencyMs > PROVIDER_KEY_DEGRADED_LATENCY_MS ? 'degraded' : 'ok',
          latencyMs,
          statusCode: response.status,
        };
      }
      const rejected = PROVIDER_KEY_CHECKS[backend]?.keyRejectedStatuses?.includes(response.status);
      return { ...classifyStatus(rejected ? 401 : response.status), latencyMs, statusCode: response.status };
    },
  };
}
