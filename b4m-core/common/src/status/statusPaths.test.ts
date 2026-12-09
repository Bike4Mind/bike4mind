import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { PUBLIC_INCIDENT_ID_PATTERN, PUBLIC_SLUG_PATTERN } from './types';
import {
  INCIDENT_ID_RE,
  PRODUCT_SLUG_RE,
  isPublicStatusPath,
  QA_SEGMENT_RE,
  QA_STATUS_SEARCH_KEYS,
  statusPathTarget,
  type StatusPathTarget,
} from './statusPaths';

const ID = 'k3v9q2m7xa';
const qa = (path: string): StatusPathTarget => ({ kind: 'qa', path });
const status = (path: string): StatusPathTarget => ({ kind: 'status', path });

describe('statusPathTarget', () => {
  it.each<[string, string, string[], StatusPathTarget]>([
    ['bare status', '/status', [], status('/')],
    ['trailing slash', '/status/', [], status('/')],
    ['other params are ignored', '/status', ['utm_source', 'ref'], status('/')],
    ['product key', '/status', ['product'], qa('/admin/qa')],
    ['tenant key', '/status/', ['tenant'], qa('/admin/qa')],
    ['every QA key', '/status', [...QA_STATUS_SEARCH_KEYS], qa('/admin/qa')],
    ['QA key among others', '/status', ['x', 'range'], qa('/admin/qa')],
    ['run', '/status/runs/r1', [], qa('/admin/qa/runs/r1')],
    ['run keeps its query to the caller', '/status/runs/r1', ['product'], qa('/admin/qa/runs/r1')],
    ['test key with parentheses and escapes', "/status/tests/a%20b(1)!'*", [], qa("/admin/qa/tests/a%20b(1)!'*")],
    ['runs without a segment', '/status/runs', [], qa('/admin/qa')],
    ['runs with only a slash', '/status/runs/', [], qa('/admin/qa')],
    ['tests without a segment', '/status/tests', [], qa('/admin/qa')],
    ['segment outside the allowed class', '/status/tests/a"b', [], qa('/admin/qa')],
    ['segment with a path separator', '/status/runs/a/b', [], qa('/admin/qa')],
    ['dot segment', '/status/runs/..', [], qa('/admin/qa')],
    ['single dot segment', '/status/tests/.', [], qa('/admin/qa')],
    ['encoded dot segment', '/status/runs/%2e%2E', [], qa('/admin/qa')],
    ['mixed encoded dot segment', '/status/runs/.%2e', [], qa('/admin/qa')],
    ['encoded single dot segment', '/status/tests/%2E', [], qa('/admin/qa')],
    ['segment that only starts with dots', '/status/runs/..a', [], qa('/admin/qa/runs/..a')],
    ['segment over 1024 characters', `/status/runs/${'a'.repeat(1025)}`, [], qa('/admin/qa')],
    [
      'segment of exactly 1024 characters',
      `/status/runs/${'a'.repeat(1024)}`,
      [],
      qa(`/admin/qa/runs/${'a'.repeat(1024)}`),
    ],
    ['history', '/status/history', [], status('/history')],
    ['history with a slash', '/status/history/', [], status('/history')],
    ['incident', `/status/incidents/${ID}`, [], status(`/incidents/${ID}`)],
    ['incident with QA keys', `/status/incidents/${ID}`, ['product'], status(`/incidents/${ID}`)],
    ['incident id too short', '/status/incidents/abc', [], status('/')],
    ['incident id with uppercase', '/status/incidents/K3V9Q2M7XA', [], status('/')],
    ['incident with a trailing segment', `/status/incidents/${ID}/x`, [], status('/')],
    ['product', '/status/products/example-app', [], status('/products/example-app')],
    ['product with a trailing slash', '/status/products/example-app/', [], status('/products/example-app')],
    ['product slug with uppercase', '/status/products/Example-App', [], status('/')],
    ['product slug traversal', '/status/products/..', [], status('/')],
    ['product with a trailing segment', '/status/products/example-app/x', [], status('/')],
    ['incidents with no id', '/status/incidents', [], status('/')],
    ['anything else under status', '/status/nope', [], status('/')],
    ['deep unknown path', '/status/a/b/c', [], status('/')],
  ])('%s', (_name, uri, keys, expected) => {
    expect(statusPathTarget(uri, keys)).toEqual(expected);
  });

  it('never returns a target that leaves the origin', () => {
    for (const uri of ['/status//evil.example.com', '/status/incidents//evil.example.com', '/status/runs///x']) {
      const target = statusPathTarget(uri, []);
      expect(target.path.startsWith('//')).toBe(false);
      expect(target.path.startsWith('/')).toBe(true);
    }
  });

  it('uses the same id pattern the incident ids are minted with', () => {
    expect(INCIDENT_ID_RE.source).toBe(PUBLIC_INCIDENT_ID_PATTERN.source);
    expect(QA_SEGMENT_RE.test('a/b')).toBe(false);
  });

  it('runs in a context with no ambient globals once its constants are supplied', () => {
    const source = `var QA_KEYS = ${JSON.stringify(QA_STATUS_SEARCH_KEYS)};
var INCIDENT_ID_RE = ${INCIDENT_ID_RE.toString()};
var QA_SEGMENT_RE = ${QA_SEGMENT_RE.toString()};
var PRODUCT_SLUG_RE = ${PRODUCT_SLUG_RE.toString()};
${statusPathTarget.toString()}
statusPathTarget`;
    const fn = vm.runInNewContext(source, Object.create(null)) as typeof statusPathTarget;
    // Compiled output may rename the function; the body is what matters.
    expect(JSON.stringify(fn('/status/runs/r1', []))).toBe(JSON.stringify(qa('/admin/qa/runs/r1')));
    expect(JSON.stringify(fn(`/status/incidents/${ID}`, []))).toBe(JSON.stringify(status(`/incidents/${ID}`)));
    expect(JSON.stringify(fn('/status/products/example-app', []))).toBe(
      JSON.stringify(status('/products/example-app'))
    );
    expect(JSON.stringify(fn('/status', ['branch']))).toBe(JSON.stringify(qa('/admin/qa')));
  });
});

describe('isPublicStatusPath', () => {
  it.each([
    ['/status', true],
    ['/status/', true],
    ['/status/history', true],
    [`/status/incidents/${ID}`, true],
    ['/status/incidents/anything', true],
    ['/status/nope', true],
    ['/status/runs/x', false],
    ['/status/runs', false],
    ['/status/tests/x', false],
    ['/', false],
    ['/new', false],
    ['/statusx', false],
    ['/admin/status', false],
    ['/admin-emergency', false],
    ['', false],
  ])('%s -> %s', (pathname, expected) => {
    expect(isPublicStatusPath(pathname)).toBe(expected);
  });
});

describe('PRODUCT_SLUG_RE', () => {
  it('matches PUBLIC_SLUG_PATTERN, which the edge copy cannot import', () => {
    expect(PRODUCT_SLUG_RE.source).toBe(PUBLIC_SLUG_PATTERN.source);
  });
});
