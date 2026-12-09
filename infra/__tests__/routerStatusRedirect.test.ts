/**
 * @vitest-environment node
 */
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { QA_STATUS_SEARCH_KEYS, statusPathTarget } from '../../b4m-core/common/src/status/statusPaths';
import { assertStatusPathTargetSerializes, minifyRouterFunction, statusRedirectInjection } from '../routerFunctionCode';

// infra/router.ts only loads inside `sst`, so wiring is asserted against its source text.
const router = readFileSync(new URL('../router.ts', import.meta.url), 'utf8');

const APP_HOST = 'app.example.com';
// A 60-character origin, long enough to stand in for a real status site hostname.
const STATUS_URL = `https://${'s'.repeat(40)}.example.com`;
const IMPORT = 'import cf from"cloudfront";';

type QueryValue = { value: string; multiValue?: { value: string }[] };
type Query = Record<string, QueryValue>;
type Outcome = { statusCode: number; location: string; cacheControl?: string } | 'passthrough';

const requestFunction = (injection: string) =>
  minifyRouterFunction(
    `import cf from "cloudfront";\nasync function handler(event) { ${injection} return event.request; }`
  );

const compile = (url: string) => {
  const code = requestFunction(statusRedirectInjection(url, APP_HOST));
  expect(code.startsWith(IMPORT)).toBe(true);
  const handler = runInNewContext(`${code.slice(IMPORT.length)};handler`, {}) as (e: unknown) => Promise<unknown>;
  return async (uri: string, querystring: Query = {}, method = 'GET', host = APP_HOST): Promise<Outcome> => {
    const request = { method, uri, headers: { host: { value: host } }, querystring };
    const result = (await handler({ request })) as {
      statusCode?: number;
      headers?: Record<string, { value: string }>;
    };
    if (result === request) return 'passthrough';
    const outcome: Outcome = { statusCode: result.statusCode!, location: result.headers!.location.value };
    if (result.headers!['cache-control']) outcome.cacheControl = result.headers!['cache-control'].value;
    return outcome;
  };
};

const withSite = compile(STATUS_URL);
const withoutSite = compile('');

const ID = 'k3v9q2m7xa';
// Every path in b4m-core/common/src/status/statusPaths.test.ts, plus edge-only shapes.
const PATHS = [
  '/status',
  '/status/',
  '/status/runs/r1',
  "/status/tests/a%20b(1)!'*",
  '/status/runs',
  '/status/runs/',
  '/status/tests',
  '/status/tests/a"b',
  '/status/runs/a/b',
  '/status/runs/..',
  '/status/tests/.',
  '/status/runs/%2e%2e',
  `/status/runs/${'a'.repeat(1025)}`,
  `/status/runs/${'a'.repeat(1024)}`,
  '/status/history',
  '/status/history/',
  `/status/incidents/${ID}`,
  '/status/incidents/abc',
  '/status/incidents/K3V9Q2M7XA',
  `/status/incidents/${ID}/x`,
  '/status/incidents',
  '/status/products/core-api',
  '/status/products/A',
  '/status/products',
  '/status/products/core-api/x',
  '/status/nope',
  '/status/a/b/c',
  '/status//evil.example.com',
  '/status/incidents//evil.example.com',
  '/status/runs///x',
  '/status/runs/r1/',
];

const QUERIES: [label: string, query: Query][] = [
  ['no query', {}],
  ['a QA key', { range: { value: '7d' } }],
  ['an unrelated key', { foo: { value: '1' } }],
  ['a QA key and an unrelated key', { foo: { value: '1' }, range: { value: '7d' } }],
];

const QA_KEYS: readonly string[] = QA_STATUS_SEARCH_KEYS;

// Deep links keep the whole query, the /admin/qa fallback only QA keys (close to apps/client/app/router.tsx).
const expected = (uri: string, query: Query, url: string): Outcome => {
  const target = statusPathTarget(uri, Object.keys(query));
  if (target.kind === 'qa') {
    const kept = Object.entries(query).filter(([key]) => target.path !== '/admin/qa' || QA_KEYS.includes(key));
    const suffix = kept.length ? '?' + kept.map(([key, { value }]) => `${key}=${value}`).join('&') : '';
    return { statusCode: 301, location: target.path + suffix, cacheControl: 'no-store' };
  }
  if (!url) return 'passthrough';
  return { statusCode: 302, location: new URL(url).origin + target.path, cacheControl: 'no-store' };
};

describe('edge status redirect matches statusPathTarget', () => {
  for (const [label, query] of QUERIES) {
    it.each(PATHS)(`with a status site, ${label}: %s`, async uri => {
      expect(await withSite(uri, query)).toEqual(expected(uri, query, STATUS_URL));
    });

    it.each(PATHS)(`without a status site, ${label}: %s`, async uri => {
      expect(await withoutSite(uri, query)).toEqual(expected(uri, query, ''));
    });
  }
});

it('redirects a product page to the status site', async () => {
  expect(await withSite('/status/products/core-api', {})).toEqual({
    statusCode: 302,
    location: new URL(STATUS_URL).origin + '/products/core-api',
    cacheControl: 'no-store',
  });
});

describe('edge status redirect query handling', () => {
  const qaLocation = async (query: Query) => {
    const outcome = await withSite('/status/runs/r1', query);
    if (outcome === 'passthrough') return outcome;
    expect(outcome.statusCode).toBe(301);
    return outcome.location;
  };

  it.each<[string, Query, string]>([
    ['empty querystring object', {}, '/admin/qa/runs/r1'],
    ['key with an empty value', { range: { value: '' } }, '/admin/qa/runs/r1?range'],
    [
      'multi-value key',
      { range: { value: '7d', multiValue: [{ value: '7d' }, { value: '30d' }] } },
      '/admin/qa/runs/r1?range=7d&range=30d',
    ],
    ['encoded key with & and =', { 'a%26b%3Dc': { value: '1' } }, '/admin/qa/runs/r1?a%26b%3Dc=1'],
    ['decoded key with & and =', { 'a&b=c': { value: '1' } }, '/admin/qa/runs/r1?a%26b%3Dc=1'],
    ['encoded space', { 'x%20y': { value: 'p%20q' } }, '/admin/qa/runs/r1?x%20y=p%20q'],
    ['decoded space', { 'x y': { value: 'p q' } }, '/admin/qa/runs/r1?x%20y=p%20q'],
    ['parentheses', { '(a)': { value: 'f(x)' } }, '/admin/qa/runs/r1?(a)=f(x)'],
    [
      'non-ASCII value',
      { q: { value: String.fromCodePoint(0xe9, 0x1f600) } },
      '/admin/qa/runs/r1?q=%C3%A9%F0%9F%98%80',
    ],
    ['CRLF value is encoded', { q: { value: 'a\r\nx-injected: 1' } }, '/admin/qa/runs/r1?q=a%0D%0Ax-injected:%201'],
  ])('%s', async (_label, query, location) => {
    expect(await qaLocation(query)).toBe(location);
  });

  it('keeps the QA query on a bare /status redirect', async () => {
    expect(await withSite('/status', { range: { value: '7d' }, product: { value: 'web' } })).toEqual({
      statusCode: 301,
      location: '/admin/qa?range=7d&product=web',
      cacheControl: 'no-store',
    });
  });

  it('drops non-QA keys on the /admin/qa fallback but keeps them on a deep link', async () => {
    const query = { foo: { value: '1' }, range: { value: '7d' } };
    for (const uri of ['/status', '/status/runs', '/status/runs/a/b']) {
      expect(await withSite(uri, query)).toMatchObject({ location: '/admin/qa?range=7d' });
    }
    expect(await withSite('/status/runs/r1', query)).toMatchObject({ location: '/admin/qa/runs/r1?foo=1&range=7d' });
    expect(await withSite('/status/runs', { foo: { value: '1' } })).toMatchObject({ location: '/admin/qa' });
  });

  it('encodes a surrogate pair as one character', async () => {
    expect(await qaLocation({ q: { value: 'a \ud83d\ude00b' } })).toBe('/admin/qa/runs/r1?q=a%20%F0%9F%98%80b');
  });

  it('falls through to the app on a lone surrogate instead of emitting a header', async () => {
    expect(await withSite('/status/runs/r1', { q: { value: 'a\ud800' } })).toBe('passthrough');
    expect(await withSite('/status/runs/r1', { ['\udc00']: { value: '1' } })).toBe('passthrough');
  });

  it('never puts a control byte in a Location header', async () => {
    for (const value of ['\r\n', '\n', '\t', '\u0000', '\u007f']) {
      const location = await qaLocation({ q: { value } });
      expect([...String(location)].filter(c => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f)).toEqual([]);
    }
  });
});

describe('edge status redirect scope', () => {
  it.each(['/statusx', '/statuses/runs/r1', '/admin/status', '/STATUS/runs/r1', '/', '/admin/qa'])(
    'leaves %s alone',
    async uri => {
      expect(await withSite(uri, { range: { value: '7d' } })).toBe('passthrough');
    }
  );

  it('redirects HEAD and ignores other methods', async () => {
    expect(await withSite('/status/runs/r1', {}, 'HEAD')).toEqual({
      statusCode: 301,
      location: '/admin/qa/runs/r1',
      cacheControl: 'no-store',
    });
    for (const method of ['POST', 'PUT', 'DELETE', 'OPTIONS']) {
      expect(await withSite('/status/runs/r1', {}, method)).toBe('passthrough');
      expect(await withSite('/status', {}, method)).toBe('passthrough');
    }
  });

  it('answers only on the app host, case-insensitively', async () => {
    expect(await withSite('/status', {}, 'GET', 'APP.Example.com')).toMatchObject({ statusCode: 302 });
    for (const host of ['example.com', 'files.example.com', 'app.example.com.evil.test']) {
      expect(await withSite('/status/runs/r1', {}, 'GET', host)).toBe('passthrough');
    }
  });

  it('emits no status-site branch without a status site URL', () => {
    const code = statusRedirectInjection('', APP_HOST);
    expect(code).not.toMatch(/302|Found/);
    expect(code).toMatch(/301/);
  });

  it('emits nothing without an app host', () => {
    expect(statusRedirectInjection(STATUS_URL, '')).toBe('');
  });

  it('refuses a serialized statusPathTarget with a renamed or unknown free name', () => {
    const source = statusPathTarget.toString();
    expect(() => assertStatusPathTargetSerializes(source)).not.toThrow();
    expect(() => assertStatusPathTargetSerializes(source.replace(/\bQA_KEYS\b/g, 'QA_KEYS2'))).toThrow(/serialized/);
    expect(() => assertStatusPathTargetSerializes(source.replace(/\bINCIDENT_ID_RE\b/g, 'INCIDENT_ID_RE2'))).toThrow(
      /serialized/
    );
    expect(() => assertStatusPathTargetSerializes(source.replace(/\bPRODUCT_SLUG_RE\b/g, 'PRODUCT_SLUG_RE2'))).toThrow(
      /serialized/
    );
    expect(() => assertStatusPathTargetSerializes(source.replace('/^(?:', '/^(?:r1|'))).toThrow(/disagrees/);
  });

  it('refuses a status site URL on the app host', () => {
    expect(() => statusRedirectInjection('https://APP.example.com/x', APP_HOST)).toThrow(/loop/);
  });

  it('is wired into the viewer-request function ahead of origin verification', () => {
    expect(router).toMatch(
      /injection: \$interpolate`\$\{usercontentGateInjection\}\$\{statusRedirectEdgeInjection\}\$\{originVerifyInjection\}/
    );
    expect(router).toMatch(/statusRedirectInjection\(\s*statusSiteWebEnvironment\.STATUS_PAGE_URL,/);
  });
});

describe('router function minification', () => {
  it('keeps the leading import and the handler entry point while renaming locals', () => {
    const code = minifyRouterFunction(
      'import cf from "cloudfront";\nasync function handler(event) { var someVeryLongLocalName = event.request; return someVeryLongLocalName; }'
    );
    expect(code.startsWith(IMPORT)).toBe(true);
    expect(code).toContain('async function handler(');
    expect(code).not.toContain('someVeryLongLocalName');
  });

  it('accepts a whitespace-minified leading import', () => {
    const code = minifyRouterFunction('import cf from"cloudfront";async function handler(e){return e}');
    expect(code.startsWith(IMPORT)).toBe(true);
    expect(minifyRouterFunction(code)).toBe(code);
  });

  it('refuses a second or non-leading cloudfront import', () => {
    expect(() =>
      minifyRouterFunction(
        'import cf from "cloudfront";\nimport cf2 from "cloudfront";\nfunction handler(e) { return e; }'
      )
    ).toThrow(/at most one cloudfront import/);
    expect(() =>
      minifyRouterFunction('var x = 1;\nimport cf from "cloudfront";\nfunction handler(e) { return e; }')
    ).toThrow(/at most one cloudfront import/);
  });

  it('refuses a surrogate code point, which the CloudFront runtime cannot compile', () => {
    for (const literal of ['/[\\uD800-\\uDBFF]/', '/\\u{dc00}/u', '"\\ud800"']) {
      expect(() => minifyRouterFunction(`function handler(e) { return ${literal}.test(e); }`)).toThrow(/surrogate/);
    }
  });

  it('keeps the status redirect within its share of the CloudFront size limit', () => {
    // Identifier minification freed about 2.5 KB of the 10,240-byte limit; the redirect may use this much of it
    // (about 1.7 KB measured with this 60-character status URL).
    const STATUS_REDIRECT_BUDGET_BYTES = 1750;
    const base = Buffer.byteLength(requestFunction(''), 'utf8');
    const size = Buffer.byteLength(requestFunction(statusRedirectInjection(STATUS_URL, APP_HOST)), 'utf8') - base;
    expect(size).toBeLessThanOrEqual(STATUS_REDIRECT_BUDGET_BYTES);
  });
});
