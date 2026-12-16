import { Readable } from 'stream';
import type { NextApiRequest, NextApiResponse } from 'next';
import { connectDB } from '@bike4mind/database/connect';
import { Logger } from '@bike4mind/observability';
import { Config } from '@bike4mind/server-utils/utils/config';
import { serializeError } from '@bike4mind/server-utils/utils/serializeError';
import { ipBlockRefusal } from '@server/middlewares/checkBlockedIP';
import { chatCompletionBaseUrl } from '@server/utils/chatCompletionBaseUrl';

/**
 * POST /api/turns-proxy (served as /api/v1/turns by a next.config rewrite) - same-origin passthrough to the ChatCompletion service's turns route, for
 * deployments where that service is on another origin (local dev, self-host). Hosted never reaches
 * this: CloudFront routes /api/v1/turns to the service before the app. The service authenticates and
 * authorizes the caller; this hop only forwards the request and streams the SSE reply back unbuffered.
 *
 * Lives outside pages/api/v1 because that tree is contract-only (scripts/check-contract-gate.sh).
 * The target is fixed (chatCompletionBaseUrl + the turns path), never derived from the request.
 */
export const config = { api: { bodyParser: false, responseLimit: false } };

const UPSTREAM_PATH = '/api/v1/turns';
const logger = new Logger({ metadata: { endpoint: '/api/turns-proxy' } });
// Hop-by-hop headers, plus the ones fetch already rewrote by decoding and re-framing the body.
const DROPPED_RESPONSE_HEADERS = new Set([
  'connection',
  'keep-alive',
  'transfer-encoding',
  'content-length',
  'content-encoding',
]);
const FORWARDED_REQUEST_HEADERS = ['authorization', 'cookie', 'content-type', 'accept', 'x-client-name', 'user-agent'];

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    res.status(405).json({ error: 'Method Not Allowed' });
    return;
  }

  // Disconnecting detaches the turn at the service. Also stop before forwarding if the client
  // left while the app was checking the network.
  const controller = new AbortController();
  res.once('close', () => controller.abort());

  // Self-host resolves trusted proxy hops at the app ingress.
  try {
    await connectDB(Config.MONGODB_URI.replace('%STAGE%', Config.STAGE), logger);
    const refusal = await ipBlockRefusal(req, 'app', logger);
    if (controller.signal.aborted) return;
    if (refusal) {
      res.status(403).json({ error: refusal.message, blocked: true });
      return;
    }
  } catch (error) {
    logger.error('Failed to check the turns proxy network', { error: serializeError(error) });
    if (!controller.signal.aborted) res.status(503).json({ error: 'Service temporarily unavailable. Retry shortly.' });
    return;
  }

  const headers: Record<string, string> = {};
  for (const name of FORWARDED_REQUEST_HEADERS) {
    const value = req.headers[name];
    if (typeof value === 'string') headers[name] = value;
  }
  // Append, never replace: keeps any chain a front proxy already set. The service may ignore it and use this hop's address.
  const remote = req.socket.remoteAddress;
  const priorChain = typeof req.headers['x-forwarded-for'] === 'string' ? req.headers['x-forwarded-for'] : '';
  const chain = [priorChain, remote].filter(Boolean).join(', ');
  if (chain) headers['x-forwarded-for'] = chain;

  let upstream: Response;
  try {
    upstream = await fetch(`${chatCompletionBaseUrl()}${UPSTREAM_PATH}`, {
      method: 'POST',
      headers,
      body: Readable.toWeb(req) as unknown as BodyInit,
      // Node's fetch requires half-duplex when the body is a stream.
      duplex: 'half',
      signal: controller.signal,
    } as RequestInit);
  } catch {
    if (!res.headersSent) res.status(502).json({ error: 'The turns service is unreachable' });
    return;
  }

  res.status(upstream.status);
  // Everything else rides through: X-Request-Id for support correlation, Retry-After and the other limit headers.
  upstream.headers.forEach((value, name) => {
    if (!DROPPED_RESPONSE_HEADERS.has(name)) res.setHeader(name, value);
  });
  // no-transform keeps Next's compression from buffering the event stream.
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  if (!upstream.body) {
    res.end();
    return;
  }
  const stream = Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]);
  stream.on('error', () => res.end());
  stream.pipe(res);
}
