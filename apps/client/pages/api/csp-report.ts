import type { NextApiRequest, NextApiResponse } from 'next';
import { Logger } from '@bike4mind/observability';

const logger = new Logger({ metadata: { service: 'cspReport' } });

// Browsers send report-uri bodies as `application/csp-report`, which Next.js hands over unparsed.
export const config = { api: { bodyParser: { sizeLimit: '16kb' } } };

const MAX_FIELD_LENGTH = 200;
const EXTENSION_SOURCE = /^(chrome|moz|safari(-web)?|ms-browser)-extension:/;

type CspViolation = {
  documentPath: string;
  directive: string;
  blocked: string;
  source: string;
  sample: string;
  disposition: string;
};

const field = (value: unknown): string => (typeof value === 'string' ? value.slice(0, MAX_FIELD_LENGTH) : '');

// Only the path: a document URL's query can carry single-use tokens.
function documentPath(value: unknown): string {
  if (typeof value !== 'string') return '';
  try {
    return new URL(value).pathname.slice(0, MAX_FIELD_LENGTH);
  } catch {
    return '';
  }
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
  const sourceFile = field(r['source-file']);
  const line = typeof r['line-number'] === 'number' ? `:${r['line-number']}` : '';
  return {
    documentPath: documentPath(r['document-uri']),
    directive: field(r['effective-directive'] ?? r['violated-directive']),
    blocked: field(r['blocked-uri']),
    source: sourceFile ? `${sourceFile}${line}` : '',
    sample: field(r['script-sample']),
    disposition: field(r.disposition),
  };
}

// Receives the browser's CSP violation reports (proxy.ts sends the report-only policy with
// `report-uri /api/csp-report`). Public by nature: browsers send reports without credentials. No DB;
// each report is one log line, and reports caused by browser extensions are dropped.
export default function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).end();
  }
  const violation = parseCspReport(req.body);
  if (violation && !EXTENSION_SOURCE.test(violation.source) && !EXTENSION_SOURCE.test(violation.blocked)) {
    logger.warn('[csp-report]', violation);
  }
  return res.status(204).end();
}
