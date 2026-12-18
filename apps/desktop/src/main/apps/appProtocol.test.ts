import { describe, expect, it, vi } from 'vitest';
import { contentTypeFor, createAppRequestHandler, INSTALLED_APP_CSP, isAllowedAppRequest } from './appProtocol';
import type { AppBundleFileRead, VerifiedAppBundle } from './bundleStore';
import { appId, buildBundle } from './__tests__/support';

const APP = appId('app-one');

async function verifiedBundle(files: Record<string, string>): Promise<VerifiedAppBundle> {
  const { descriptor } = await buildBundle(files);
  // Built honestly, so it would pass readAppBundle; the store's own tests cover that path.
  const parsed = descriptor as unknown as VerifiedAppBundle['descriptor'];
  return { hash: descriptor.hash, descriptor: parsed, files: new Map(parsed.files.map(file => [file.path, file])) };
}

function okRead(bundle: VerifiedAppBundle, path: string, text: string): AppBundleFileRead {
  const file = bundle.files.get(path);
  if (!file) return { status: 'not_found' };
  return { status: 'ok', file, bytes: new TextEncoder().encode(text) };
}

describe('the b4m-app request handler', () => {
  it('serves nothing while no verified bundle is active for the app', async () => {
    const readFile = vi.fn();
    const handler = createAppRequestHandler(APP, { activeBundle: () => null, readFile });
    const response = await handler(new Request('b4m-app://app-one/index.html'));
    expect(response.status).toBe(404);
    expect(readFile).not.toHaveBeenCalled();
  });

  it("never serves another app's files through this app's session", async () => {
    const bundle = await verifiedBundle({ 'index.html': 'x' });
    const activeBundle = vi.fn(() => bundle);
    const handler = createAppRequestHandler(APP, {
      activeBundle,
      readFile: async () => okRead(bundle, 'index.html', 'x'),
    });
    expect((await handler(new Request('b4m-app://app-two/index.html'))).status).toBe(404);
    expect(activeBundle).not.toHaveBeenCalled();
  });

  it('serves a file with the CSP, its own content type and the entry at the origin root', async () => {
    const bundle = await verifiedBundle({ 'index.html': '<p>hi</p>' });
    const readFile = vi.fn(async (_bundle: VerifiedAppBundle, path: string) => okRead(bundle, path, '<p>hi</p>'));
    const handler = createAppRequestHandler(APP, { activeBundle: () => bundle, readFile });

    const response = await handler(new Request('b4m-app://app-one/'));

    expect(readFile).toHaveBeenCalledWith(bundle, 'index.html');
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('<p>hi</p>');
    expect(response.headers.get('Content-Security-Policy')).toBe(INSTALLED_APP_CSP);
    expect(response.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
    expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
  });

  it('percent-decodes the path before looking it up', async () => {
    const bundle = await verifiedBundle({ 'index.html': 'x', 'my file.js': 'y' });
    const readFile = vi.fn(async (_bundle: VerifiedAppBundle, path: string) => okRead(bundle, path, 'y'));
    const handler = createAppRequestHandler(APP, { activeBundle: () => bundle, readFile });
    expect((await handler(new Request('b4m-app://app-one/my%20file.js'))).status).toBe(200);
    expect(readFile).toHaveBeenCalledWith(bundle, 'my file.js');
  });

  it('never reads a path outside the bundle, however it is encoded', async () => {
    const bundle = await verifiedBundle({ 'index.html': 'x', 'a/page.js': 'y', 'secret.js': 'z' });
    const readFile = vi.fn(async (_bundle: VerifiedAppBundle, path: string) => okRead(bundle, path, 'z'));
    const handler = createAppRequestHandler(APP, { activeBundle: () => bundle, readFile });

    for (const path of [
      '..%2Fsecret.js',
      'a%2Fpage.js',
      'a%2fpage.js',
      'a%5Cpage.js',
      'a\\page.js',
      'a%00.js',
      '%25',
      'a//page.js',
      '%ZZ',
    ]) {
      expect((await handler(new Request(`b4m-app://app-one/${path}`))).status, path).toBe(404);
    }
    expect(readFile).not.toHaveBeenCalled();

    // Dot segments, plain or encoded, are resolved by the URL parser inside the origin.
    for (const path of ['a/%2e%2e/secret.js', 'a/%2E%2E/%2e%2e/secret.js', 'a/../../secret.js']) {
      expect((await handler(new Request(`b4m-app://app-one/${path}`))).status, path).toBe(200);
    }
    for (const [, requested] of readFile.mock.calls) expect(requested).toBe('secret.js');
  });

  it('sets the Content-Type from the extension, not from the descriptor', async () => {
    const bundle = await verifiedBundle({ 'index.html': 'x', 'notes.txt': '<script>', 'blob.bin': 'b', noext: 'n' });
    for (const file of bundle.files.values()) Object.assign(file, { content_type: 'text/html' });
    const handler = createAppRequestHandler(APP, {
      activeBundle: () => bundle,
      readFile: async (_bundle, path) => okRead(bundle, path, 'x'),
    });
    const typeOf = async (path: string) =>
      (await handler(new Request(`b4m-app://app-one/${path}`))).headers.get('Content-Type');
    expect(await typeOf('notes.txt')).toBe('text/plain; charset=utf-8');
    expect(await typeOf('blob.bin')).toBe('application/octet-stream');
    expect(await typeOf('noext')).toBe('application/octet-stream');
    expect(contentTypeFor('a/b/Script.MJS')).toBe('text/javascript; charset=utf-8');
    expect(contentTypeFor('.html')).toBe('application/octet-stream');
  });

  it('answers 500, not the bytes, for a file that failed verification', async () => {
    const bundle = await verifiedBundle({ 'index.html': 'x' });
    const handler = createAppRequestHandler(APP, {
      activeBundle: () => bundle,
      readFile: async () => ({ status: 'corrupt' }),
    });
    const response = await handler(new Request('b4m-app://app-one/index.html'));
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain('x');
  });

  it('refuses anything but GET and HEAD', async () => {
    const bundle = await verifiedBundle({ 'index.html': 'x' });
    const handler = createAppRequestHandler(APP, { activeBundle: () => bundle, readFile: vi.fn() });
    expect((await handler(new Request('b4m-app://app-one/index.html', { method: 'POST', body: 'x' }))).status).toBe(
      405
    );
  });
});

describe('the installed-app CSP', () => {
  it('keeps the network closed and inline code open', () => {
    expect(INSTALLED_APP_CSP).toContain("connect-src 'self'");
    expect(INSTALLED_APP_CSP).toContain("script-src 'self' 'unsafe-inline'");
    expect(INSTALLED_APP_CSP).toContain("default-src 'none'");
    expect(INSTALLED_APP_CSP).not.toMatch(/https?:/);
  });
});

describe('isAllowedAppRequest', () => {
  it("admits the app's own origin and in-page URLs, nothing else", () => {
    expect(isAllowedAppRequest(APP, 'b4m-app://app-one/data.json')).toBe(true);
    expect(isAllowedAppRequest(APP, 'data:text/plain,hi')).toBe(true);
    expect(isAllowedAppRequest(APP, 'blob:b4m-app://app-one/1234')).toBe(true);
    expect(isAllowedAppRequest(APP, 'b4m-app://app-two/data.json')).toBe(false);
    expect(isAllowedAppRequest(APP, 'https://example.com/')).toBe(false);
    expect(isAllowedAppRequest(APP, 'b4m-app://user@app-one/')).toBe(false);
  });
});
