import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';

const warn = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/observability', () => ({
  Logger: class {
    warn = warn;
  },
}));

import handler, { parseCspReport } from '../csp-report';

const REPORT = {
  'csp-report': {
    'document-uri': 'https://app.example.com/auth/success?hop=secret-token',
    'effective-directive': 'script-src-elem',
    'violated-directive': 'script-src-elem',
    'blocked-uri': 'inline',
    'source-file': 'https://app.example.com/notebooks',
    'line-number': 12,
    'script-sample': 'alert(1)',
    disposition: 'report',
  },
};

function call(method: string, body: unknown) {
  const res = { status: vi.fn(), end: vi.fn(), setHeader: vi.fn() };
  res.status.mockReturnValue(res);
  handler({ method, body } as NextApiRequest, res as unknown as NextApiResponse);
  return res;
}

describe('parseCspReport', () => {
  it('reads a report-uri body sent as a string, keeping only the document path', () => {
    expect(parseCspReport(JSON.stringify(REPORT))).toEqual({
      documentPath: '/auth/success',
      directive: 'script-src-elem',
      blocked: 'inline',
      source: 'https://app.example.com/notebooks:12',
      sample: 'alert(1)',
      disposition: 'report',
    });
  });

  it('caps each field', () => {
    const long = { 'csp-report': { ...REPORT['csp-report'], 'script-sample': 'x'.repeat(5000) } };
    expect(parseCspReport(long)?.sample).toHaveLength(200);
  });

  it.each([['not json'], [null], [{}], [{ 'csp-report': 'x' }], [[REPORT]]])('ignores %j', body => {
    expect(parseCspReport(body)).toBeUndefined();
  });
});

describe('POST /api/csp-report', () => {
  beforeEach(() => warn.mockClear());

  it('logs a report and answers 204', () => {
    const res = call('POST', JSON.stringify(REPORT));
    expect(res.status).toHaveBeenCalledWith(204);
    expect(warn).toHaveBeenCalledWith('[csp-report]', expect.objectContaining({ documentPath: '/auth/success' }));
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret-token');
  });

  it('drops reports caused by a browser extension', () => {
    const fromExtension = {
      'csp-report': { ...REPORT['csp-report'], 'source-file': 'chrome-extension://abc/content.js' },
    };
    expect(call('POST', JSON.stringify(fromExtension)).status).toHaveBeenCalledWith(204);
    expect(warn).not.toHaveBeenCalled();
  });

  it('answers 204 without logging a body it cannot read', () => {
    expect(call('POST', 'garbage').status).toHaveBeenCalledWith(204);
    expect(warn).not.toHaveBeenCalled();
  });

  it('accepts only POST', () => {
    const res = call('GET', undefined);
    expect(res.status).toHaveBeenCalledWith(405);
    expect(res.setHeader).toHaveBeenCalledWith('Allow', 'POST');
  });
});
