import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { exportRequestAllowed } from './exportWindow';

vi.mock('electron', () => ({ BrowserWindow: class {}, powerSaveBlocker: {}, session: {} }));

const root = resolve('/apps/b4m~1/[beta] build/renderer');
const page = pathToFileURL(join(root, 'production-export.html')).href;

describe('exportRequestAllowed', () => {
  it('loads the app files however the URL escapes the install path', () => {
    expect(exportRequestAllowed(page, root)).toBe(true);
    const loose = page.replace('%7E', '~').replace('%5B', '[').replace('%5D', ']');
    expect(loose).not.toBe(page);
    expect(exportRequestAllowed(loose, root)).toBe(true);
    expect(exportRequestAllowed('data:image/svg+xml,x', root)).toBe(true);
  });

  it.each([
    ['the network', 'https://example.com/x.js'],
    ['a file outside the app', pathToFileURL(resolve('/etc/passwd')).href],
    ['a sibling folder with the same prefix', `${pathToFileURL(root).href}-other/x.js`],
    ['a path that climbs out', `${pathToFileURL(root).href}/../main/index.js`],
    ['an escaped separator', `${pathToFileURL(root).href}/..%2Fmain/index.js`],
    ['something that is not a URL', 'nope'],
  ])('refuses %s', (_label, url) => {
    expect(exportRequestAllowed(url, root)).toBe(false);
  });

  it('allows only the dev server in a dev build', () => {
    const dev = 'http://localhost:4000';
    expect(exportRequestAllowed('http://localhost:4000/src/x.ts', root, dev)).toBe(true);
    expect(exportRequestAllowed('ws://localhost:4000/', root, dev)).toBe(true);
    expect(exportRequestAllowed('http://localhost:4001/x', root, dev)).toBe(false);
    expect(exportRequestAllowed(page, root, dev)).toBe(false);
  });
});
