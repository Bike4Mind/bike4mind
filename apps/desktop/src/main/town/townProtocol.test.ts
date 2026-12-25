import { describe, expect, it, vi } from 'vitest';
import type { TownBundle, TownFileRead } from './TownBundleStore';
import { createTownRequestHandler, TOWN_CSP } from './townProtocol';

const file = (path: string) => ({ path, size: 1, sha256: '0'.repeat(64) });
const files = ['index.html', 'assets/app.js', 'assets/a b.png', 'assets/data.exe'].map(file);
const bundle: TownBundle = {
  manifest: { contract: 1, version: 'v1', entry: 'index.html', files },
  files: new Map(files.map(entry => [entry.path, entry])),
};

function handler(
  active: TownBundle | null = bundle,
  status: TownFileRead['status'] = 'ok',
  storageReset: () => (() => Promise<void>) | null = () => null
) {
  const readFile = vi.fn(async (_bundle: TownBundle, path: string): Promise<TownFileRead> => {
    if (status !== 'ok') return { status };
    return bundle.files.has(path) ? { status: 'ok', bytes: new Uint8Array([120]) } : { status: 'not_found' };
  });
  const handle = createTownRequestHandler({ activeBundle: () => active, readFile, storageReset });
  return { readFile, get: (url: string, method = 'GET') => handle(new Request(url, { method })) };
}

describe('the town scheme', () => {
  it('serves the entry at the root, and each file under the type its name says', async () => {
    const { get, readFile } = handler();
    const root = await get('b4m-town://app/');
    expect(root.status).toBe(200);
    expect(root.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(readFile).toHaveBeenCalledWith(bundle, 'index.html');
    expect((await get('b4m-town://app/assets/app.js?v=1')).headers.get('content-type')).toMatch(/^text\/javascript/);
    expect((await get('b4m-town://app/assets/a%20b.png')).headers.get('content-type')).toBe('image/png');
    expect((await get('b4m-town://app/assets/data.exe')).headers.get('content-type')).toBe('application/octet-stream');
  });

  it('puts the policy and nosniff on every answer, refusals included', async () => {
    const answers = [
      await handler().get('b4m-town://app/'),
      await handler().get('b4m-town://app/missing.js'),
      await handler().get('b4m-town://app/', 'POST'),
      await handler(null).get('b4m-town://app/'),
      await handler(bundle, 'corrupt').get('b4m-town://app/'),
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

  it("serves only the page that empties the storage until another account's is gone", async () => {
    let pending = true;
    const finish = async () => void (pending = false);
    const { get, readFile } = handler(bundle, 'ok', () => (pending ? finish : null));
    expect(await (await get('b4m-town://app/')).text()).toContain('/.reset.js');
    expect(await (await get('b4m-town://app/.reset.js')).text()).toContain('localStorage.clear()');
    expect((await get('b4m-town://app/index.html')).status).toBe(404);
    expect((await get('b4m-town://other/.reset-done')).status).toBe(404);
    expect(readFile).not.toHaveBeenCalled();
    expect((await get('b4m-town://app/.reset-done')).status).toBe(200);
    await get('b4m-town://app/');
    expect(readFile).toHaveBeenCalledWith(bundle, 'index.html');
    expect((await get('b4m-town://app/.reset-done')).status).toBe(404);
  });

  it('refuses another host and encoded separators without reading anything', async () => {
    const { get, readFile } = handler();
    for (const url of [
      'b4m-town://other/index.html',
      'b4m-town://app/assets%2fapp.js',
      'b4m-town://app/assets%5Capp.js',
      'b4m-town://app//index.html',
      'b4m-town://app/%E0%A4%A',
    ]) {
      expect((await get(url)).status, url).toBe(404);
    }
    expect(readFile).not.toHaveBeenCalled();
  });
});
