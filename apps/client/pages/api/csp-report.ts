import type { NextApiRequest, NextApiResponse } from 'next';
import { Logger } from '@bike4mind/observability';

const logger = new Logger({ metadata: { service: 'cspReport' } });

// Browsers send report-uri bodies as `application/csp-report`, which Next.js hands over unparsed.
export const config = { api: { bodyParser: { sizeLimit: '16kb' } } };

const MAX_FIELD_LENGTH = 200;
// Browsers report a non-http(s) URL as its bare scheme (`chrome-extension`), or in full.
const EXTENSION_SCHEME = /^(chrome|moz|safari(-web)?|ms-browser)-extension(:|$)/;

type CspViolation = {
  documentPath: string;
  directive: string;
  blocked: string;
  source: string;
  sample: string;
  disposition: string;
};

const field = (value: unknown): string => (typeof value === 'string' ? value.slice(0, MAX_FIELD_LENGTH) : '');

/**
 * A reported URL cut down to its origin and first path segment. A query, and deeper path segments
 * of some client routes (share and unlisted links), can carry tokens. A value that is not an
 * http(s) URL (`inline`, `eval`, a bare scheme) is kept as is.
 */
function coarseUrl(value: unknown): string {
  const text = field(value);
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return text;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return url.protocol.slice(0, -1);
  const firstSegment = url.pathname.split('/')[1] ?? '';
  return `${url.origin}/${firstSegment}`;
}

/** Reads a report-uri body (`{"csp-report": {...}}`); returns undefined for anything else. */
export function parseCspReport(body: unknown): CspViolation | undefined {
  let parsed: unknown = body;
  if (typeof body === 'string') {
    try {
      parsed = JSON.parse(body);
    } catch {
      return undefined;
    }
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const report: unknown = (parsed as Record<string, unknown>)['csp-report'];
  if (typeof report !== 'object' || report === null) return undefined;
  const r = report as Record<string, unknown>;
  const documentUrl = coarseUrl(r['document-uri']);
  return {
    documentPath: documentUrl.startsWith('http') ? new URL(documentUrl).pathname : '',
    directive: field(r['effective-directive'] ?? r['violated-directive']),
    blocked: coarseUrl(r['blocked-uri']),
    source: coarseUrl(r['source-file']),
    sample: field(r['script-sample']),
    disposition: field(r.disposition),
  };
}

// Receives the browser's CSP violation reports (proxy.ts sends the report-only policy with
// `report-uri /api/csp-report`). It requires no auth: browsers send reports without an auth header.
// No DB; each report is one log line, and reports caused by browser extensions are dropped.
export default function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).end();
  }
  const violation = parseCspReport(req.body);
  if (violation && !EXTENSION_SCHEME.test(violation.source) && !EXTENSION_SCHEME.test(violation.blocked)) {
    logger.warn('[csp-report]', violation);
  }
  return res.status(204).end();
}
