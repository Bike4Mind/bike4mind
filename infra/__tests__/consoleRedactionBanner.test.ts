/**
 * @vitest-environment node
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { consoleRedactionBanner, withBundleMark } from '../consoleRedactionBanner';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
// sst.config.ts only loads inside `sst`, so its wiring is asserted against the source text.
const sstConfig = readFileSync(path.join(REPO_ROOT, 'sst.config.ts'), 'utf8');

describe('consoleRedactionBanner', () => {
  const banner = consoleRedactionBanner(REPO_ROOT);

  it('is a self-contained script with no module imports', () => {
    expect(banner).not.toMatch(/\brequire\(|^\s*import\s/m);
  });

  it('wraps the console it runs against', () => {
    const log = vi.fn();
    const error = vi.fn();
    const fakeConsole = {
      log,
      info: vi.fn(),
      warn: vi.fn(),
      error,
      debug: vi.fn(),
      trace: vi.fn(),
      dir: vi.fn(),
      table: vi.fn(),
    };
    runInNewContext(banner, { console: fakeConsole, Buffer });

    fakeConsole.error('send failed for', 'jane@example.com', { otc: '123456' });
    expect(error).toHaveBeenCalledWith('send failed for', '***@example.com', { otc: '[REDACTED]' });
  });
});

describe('withBundleMark', () => {
  it('leaves the banner alone when no mark is set', () => {
    expect(withBundleMark('banner()', '')).toBe('banner()');
  });

  it('reads the mark from the deploy environment by default', () => {
    vi.stubEnv('FUNCTION_BUNDLE_MARK', 'redo-7-2');
    expect(withBundleMark('banner()')).toBe('/* redo-7-2 */banner()');
    vi.stubEnv('FUNCTION_BUNDLE_MARK', '');
    expect(withBundleMark('banner()')).toBe('banner()');
    vi.unstubAllEnvs();
  });

  it('puts the mark in front as a comment, so the bundle changes and the script does not', () => {
    expect(withBundleMark('banner()', 'redo-123-1')).toBe('/* redo-123-1 */banner()');
  });

  it('keeps a mark from closing the comment', () => {
    expect(withBundleMark('banner()', 'a*/process.exit()/*b')).toBe('/* aprocess.exitb */banner()');
    expect(withBundleMark('banner()', '*/ /*')).toBe('banner()');
  });
});

describe('sst.config.ts wiring', () => {
  it('ships the shim as nodejs.banner, not as an esbuild inject', () => {
    // SST's Function builder drops esbuild `inject` without an error, so an inject never reaches the bundle.
    expect(sstConfig).toContain('withBundleMark(consoleRedactionBanner($cli.paths.root))');
    expect(sstConfig).toMatch(/return \{ \.\.\.nodejs, banner,/);
    expect(sstConfig).not.toMatch(/\binject\b/);
  });
});
