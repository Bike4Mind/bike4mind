import type { INetworkMeta } from '@bike4mind/common';
import { ForbiddenError, ja4FingerprintSchema } from '@bike4mind/common';
import { authEventRepository } from '@bike4mind/database/models/auth/AuthEventModel';
import { User } from '@bike4mind/database/models/auth/UserModel';
import { isDeployedStage } from '@bike4mind/server-utils/utils/config';
import { getClientIp, getClientNetwork, type ClientIpRequest } from '@bike4mind/server-utils/utils/ip';
import { CLOUDFRONT_VIEWER_JA4_HEADER } from '@bike4mind/server-utils/utils/trustedClientIpHeaders';
import { DATACENTER_ASNS } from '@bike4mind/server-utils/auth/datacenterAsns';
import { isTorExit } from '@bike4mind/server-utils/security/torExit';
import { requestRiskEvidenceRefresh } from '@bike4mind/server-utils/auth/riskEvidence';
import { alertSignupNetworkBurst } from './signupNetworkAlerts';
import { withAccountNotPurging } from './withAccountNotPurging';
import { Logger } from '@bike4mind/observability';

const logger = new Logger({ metadata: { service: 'networkMeta' } });

// x-amzn-waf- + the InsertHeaders name of the forward-anon-ip-label / forward-bot-signal-label rules
// in infra/waf/bike4mind-api-protection-dev.json.
const WAF_ANON_IP_HEADER = 'x-amzn-waf-x-waf-anon-ip';
const WAF_BOT_SIGNAL_HEADER = 'x-amzn-waf-x-waf-bot-signal';

export type NetworkRequest = ClientIpRequest & {
  headers: Record<string, string | string[] | undefined>;
};

/**
 * The network a request came from. ASN and country come from CloudFront's viewer headers only;
 * when the distribution does not forward them every derived field is null, never a guess.
 */
export function readNetworkMeta(req: NetworkRequest): INetworkMeta {
  const ip = getClientIp(req);
  const userAgent = req.headers['user-agent'];
  const { asn, country } = getClientNetwork(req);
  const deployed = isDeployedStage();
  const ja4 = deployed ? ja4FingerprintSchema.safeParse(req.headers[CLOUDFRONT_VIEWER_JA4_HEADER]) : null;
  // AWS WAF prefixes every header it inserts with x-amzn-waf-. Null unless the attached ACL carries
  // the label-forward rules (WAF_LABEL_FORWARDING, set in infra/web.ts), so "not checked" is never
  // stored as "clean".
  const wafForwarding = deployed && process.env.WAF_LABEL_FORWARDING === 'true';
  const wafAnonIp = wafForwarding ? req.headers[WAF_ANON_IP_HEADER] === '1' : null;
  const wafBotSignal = wafForwarding ? req.headers[WAF_BOT_SIGNAL_HEADER] === '1' : null;
  return {
    ip: ip === 'unknown' ? null : ip,
    userAgent: (Array.isArray(userAgent) ? userAgent[0] : userAgent) || null,
    asn,
    asnOrg: asn === null ? null : (DATACENTER_ASNS.get(asn) ?? null),
    country,
    isDatacenter: asn === null ? null : DATACENTER_ASNS.has(asn),
    ja4: ja4?.success ? ja4.data : null,
    wafAnonIp,
    wafBotSignal,
  };
}

// Logger's argument handling is hardened against hostile values, and it writes through console.warn as before,
// so logging adds no new way to break the never-throw contract below.
function warnNotRecorded(what: string, err: unknown): void {
  logger.warn(`[auth] ${what} not recorded`, { error: err });
}

async function requestRiskEvidenceRefreshSafely(userId: string, trigger: 'signup' | 'login'): Promise<void> {
  try {
    await requestRiskEvidenceRefresh(userId, trigger, logger);
  } catch (err) {
    warnNotRecorded('risk evidence refresh request', err);
  }
}

/**
 * Stamp the signup's network on the new user (once: a retried handler keeps the first capture), log a
 * signup AuthEvent, and raise a burst alert when its IP or network is busy. Each step fails on its
 * own. Never throws: losing this metadata must not
 * fail an account creation.
 */
export async function recordSignupNetwork(opts: {
  req: NetworkRequest;
  userId: string;
  method: string;
  clientId?: string | null;
}): Promise<void> {
  const meta = readNetworkMeta(opts.req);
  try {
    await User.updateOne(
      { _id: opts.userId, signupMeta: null },
      { $set: { signupMeta: { ...meta, capturedAt: new Date(), isTorExit: await isTorExit(meta.ip) } } }
    );
  } catch (err) {
    warnNotRecorded('signup network metadata', err);
  }
  try {
    await authEventRepository.record({
      ...meta,
      userId: opts.userId,
      type: 'signup',
      method: opts.method,
      ...(opts.clientId ? { clientId: opts.clientId } : {}),
    });
  } catch (err) {
    warnNotRecorded('signup event', err);
  }
  // After the AuthEvent write, so the burst count includes this account.
  await alertSignupNetworkBurst({ network: meta, userId: opts.userId, method: opts.method });
  await requestRiskEvidenceRefreshSafely(opts.userId, 'signup');
}

/** Log a login AuthEvent. Never throws: a lost row must not fail the sign-in. */
export async function recordLoginEvent(opts: { req: NetworkRequest; userId: string; method: string }): Promise<void> {
  try {
    await withAccountNotPurging(opts.userId, () =>
      authEventRepository.record({
        ...readNetworkMeta(opts.req),
        userId: opts.userId,
        type: 'login',
        method: opts.method,
      })
    );
  } catch (err) {
    warnNotRecorded('login event', err);
    if (err instanceof ForbiddenError) return;
  }
  await requestRiskEvidenceRefreshSafely(opts.userId, 'login');
}
