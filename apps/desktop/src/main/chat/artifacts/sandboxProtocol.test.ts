import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { SHARED_LIB_PATHS, TAILWIND_SCRIPT_PATH, artifactLibFile } from './artifactLibs';

const handle = vi.hoisted(() => vi.fn<(scheme: string, handler: (request: Request) => Promise<Response>) => void>());
vi.mock('electron', () => ({ protocol: { handle } }));

const { ARTIFACT_PRIVILEGED_SCHEME, FRAME_CSP, SANDBOX_CSP, registerArtifactProtocol } =
  await import('./sandboxProtocol');

const directive = (policy: string, name: string) =>
  policy
    .split('; ')
    .find(part => part.startsWith(`${name} `))
    ?.slice(name.length + 1);

let libDir: string;
let get: (url: string) => Promise<Response>;

beforeAll(async () => {
  libDir = await mkdtemp(join(tmpdir(), 'artifact-libs-'));
  await writeFile(join(libDir, 'react@18.x.js'), 'window.React = {};');
  await writeFile(join(libDir, 'secret.js'), 'secret');
  registerArtifactProtocol(libDir);
  const [, handler] = handle.mock.calls[0];
  get = url => handler({ url } as Request);
});
afterAll(() => rm(libDir, { recursive: true, force: true }));

describe('the artifact frame policy', () => {
  it('allows inline script and the app library folder, and evaluates no strings', () => {
    expect(directive(FRAME_CSP, 'script-src')).toBe("'unsafe-inline' b4m-artifact://sandbox/static/lib/");
    expect(FRAME_CSP).not.toContain('unsafe-eval');
  });

  it('admits no connection, nested document, form or remote source', () => {
    expect(directive(FRAME_CSP, 'default-src')).toBe("'none'");
    for (const name of ['connect-src', 'frame-src', 'child-src', 'object-src', 'form-action', 'base-uri']) {
      expect(directive(FRAME_CSP, name)).toBe("'none'");
    }
    expect(FRAME_CSP).not.toMatch(/https?:|\*/);
  });

  it('adds nothing to the policy the browser pane uses', () => {
    expect(directive(SANDBOX_CSP, 'script-src')).toBe("'unsafe-inline'");
  });

  it('gives the scheme no fetch and no exemption from policy', () => {
    expect(ARTIFACT_PRIVILEGED_SCHEME.privileges).toEqual({ standard: true, secure: true });
  });
});

describe('the artifact protocol', () => {
  const isShell = async (response: Response) => {
    expect(response.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
    expect(await response.text()).toContain('artifact-sandbox-ready');
  };

  it('serves a listed library as script', async () => {
    const response = await get('b4m-artifact://sandbox/static/lib/react@18.x.js');
    expect(response.headers.get('Content-Type')).toBe('text/javascript; charset=utf-8');
    await expect(response.text()).resolves.toBe('window.React = {};');
  });

  it('answers a listed library the build did not copy with a logged 404', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const response = await get(`b4m-artifact://sandbox${TAILWIND_SCRIPT_PATH}`);
    expect(response.status).toBe(404);
    expect(response.headers.get('Content-Security-Policy')).toBe(FRAME_CSP);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('tailwind@3.x.js'));
    warn.mockRestore();
  });

  it.each([
    'b4m-artifact://sandbox/',
    'b4m-artifact://sandbox/static/lib/secret.js',
    'b4m-artifact://sandbox/static/lib/../../secret.js',
    'b4m-artifact://sandbox/static/lib/..%2Fsecret.js',
    'b4m-artifact://sandbox/react@18.x.js',
    'b4m-artifact://view/static/lib/react@18.x.js',
  ])('answers %s with the empty shell', async url => {
    await isShell(await get(url));
  });

  it.each(['b4m-artifact://sandbox/', 'b4m-artifact://sandbox/static/lib/react@18.x.js'])(
    'sends the whole policy with %s',
    async url => {
      const { headers } = await get(url);
      expect(headers.get('Content-Security-Policy')).toBe(FRAME_CSP);
      expect(headers.get('Connection-Allowlist')).toBe('()');
      expect(headers.get('X-Content-Type-Options')).toBe('nosniff');
    }
  );
});

describe('the library files', () => {
  it('all sit in the one folder the policy names', () => {
    for (const path of [...SHARED_LIB_PATHS, TAILWIND_SCRIPT_PATH]) expect(path).toMatch(/^\/static\/lib\/[^/]+$/);
  });

  it('exist in the folders the build copies them from', () => {
    const desktop = resolve(__dirname, '../../../..');
    for (const path of SHARED_LIB_PATHS) {
      expect(existsSync(join(desktop, '../client/public', path)), path).toBe(true);
    }
    expect(existsSync(join(desktop, 'vendor/artifact-libs', artifactLibFile(TAILWIND_SCRIPT_PATH) ?? ''))).toBe(true);
  });
});
