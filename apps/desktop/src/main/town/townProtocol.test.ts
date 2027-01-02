import { describe, expect, it, vi } from 'vitest';
import type { TownBundle, TownFileRead } from './TownBundleStore';
import { createTownRequestHandler, TOWN_CSP } from './townProtocol';

const file = (path: string) => ({ path, size: 1, sha256: '0'.repeat(64) });
const files = ['index.html', 'assets/app.js', 'assets/a b.png', 'assets/data.exe'].map(file);
const bundle: TownBundle = {
  id: 'v1',
  manifest: { contract: 1, version: 'v1', entry: 'index.html', files },
  files: new Map(files.map(entry => [entry.path, entry])),
};

const origin = 'b4m-town://account.app';
const page = { origin, viewId: 'view-a' };

function handler(active: TownBundle | null = bundle, status: TownFileRead['status'] = 'ok') {
  const activePage = active && { page, bundle: active, serverUrl: 'https://app.example.test' };
  const readFile = vi.fn(async (_active: typeof activePage, path: string): Promise<TownFileRead> => {
    if (status !== 'ok') return { status };
    return bundle.files.has(path) ? { status: 'ok', bytes: new Uint8Array([120]) } : { status: 'not_found' };
  });
  const handle = createTownRequestHandler({ activePage: () => activePage, readFile });
  return { activePage, readFile, get: (url: string, method = 'GET') => handle(new Request(url, { method })) };
}

describe('the town scheme', () => {
  it('serves the entry at the root, and each file under the type its name says', async () => {
    const { activePage, get, readFile } = handler();
    const root = await get('b4m-town://account.app/');
    expect(root.status).toBe(200);
    expect(root.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(readFile).toHaveBeenCalledWith(activePage, 'index.html');
    expect((await get('b4m-town://account.app/assets/app.js?v=1')).headers.get('content-type')).toMatch(
      /^text\/javascript/
    );
    expect((await get('b4m-town://account.app/assets/a%20b.png')).headers.get('content-type')).toBe('image/png');
    expect((await get('b4m-town://account.app/assets/data.exe')).headers.get('content-type')).toBe(
      'application/octet-stream'
    );
  });

  it('puts the policy and nosniff on every answer, refusals included', async () => {
    const answers = [
      await handler().get('b4m-town://account.app/'),
      await handler().get('b4m-town://account.app/missing.js'),
      await handler().get('b4m-town://account.app/', 'POST'),
      await handler(null).get('b4m-town://account.app/'),
      await handler(bundle, 'corrupt').get('b4m-town://account.app/'),
    ];
    expect(answers.map(answer => answer.status)).toEqual([200, 404, 405, 404, 500]);
    for (const { headers } of answers) {
      expect(headers.get('content-security-policy')).toBe(TOWN_CSP);
      expect(headers.get('x-content-type-options')).toBe('nosniff');
    }
  });

  it('names no remote origin and no eval', () => {
    expect(TOWN_CSP).toContain("default-src 'none'");
    expect(TOWN_CSP).toContain("script-src 'self';");
    expect(TOWN_CSP).toContain("connect-src 'self';");
    expect(TOWN_CSP).toContain("form-action 'none'");
    expect(TOWN_CSP).not.toMatch(/https?:|wss?:|\*|eval/);
  });

  it('does not deliver a resource that finishes after a sign-out', async () => {
    const { activePage } = handler();
    let current = activePage;
    const read = Promise.withResolvers<TownFileRead>();
    const handle = createTownRequestHandler({ activePage: () => current, readFile: () => read.promise });
    const response = handle(new Request(`${origin}/`));
    current = null;
    read.resolve({ status: 'ok', bytes: new Uint8Array([120]) });
    expect((await response).status).toBe(404);
  });

  it('leaves the body empty for HEAD responses', async () => {
    const { get } = handler();
    const found = await get(`${origin}/`, 'HEAD');
    const missing = await get(`${origin}/missing.js`, 'HEAD');
    expect([found.status, missing.status]).toEqual([200, 404]);
    expect([await found.text(), await missing.text()]).toEqual(['', '']);
  });

  it('refuses another host and encoded separators without reading anything', async () => {
    const { get, readFile } = handler();
    for (const url of [
      'b4m-town://other/index.html',
      'b4m-town://account.app/assets%2fapp.js',
      'b4m-town://account.app/assets%5Capp.js',
      'b4m-town://account.app//index.html',
      'b4m-town://account.app/%E0%A4%A',
    ]) {
      expect((await get(url)).status, url).toBe(404);
    }
    expect(readFile).not.toHaveBeenCalled();
  });
});
