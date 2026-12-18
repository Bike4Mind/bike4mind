import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Exercises apps/client/scripts/pruneServerTrace.mjs, which edits the .nft.json traces OpenNext
 * builds the hosted server function from. Run as a subprocess: postbuild depends on its exit code.
 */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const SCRIPT = path.join(REPO_ROOT, 'apps', 'client', 'scripts', 'pruneServerTrace.mjs');

const PNPM = '../../../../node_modules/.pnpm';
const KEPT = [
  `${PNPM}/tiktoken@1.0.22/node_modules/tiktoken/package.json`,
  `${PNPM}/tiktoken@1.0.22/node_modules/tiktoken/tiktoken.cjs`,
  `${PNPM}/tiktoken@1.0.22/node_modules/tiktoken/tiktoken_bg.wasm`,
  `${PNPM}/next@16.4.5_@playwright+test@1.65.0/node_modules/next/dist/server/next-server.js`,
  `${PNPM}/mongoose@8.24.8/node_modules/mongoose/index.js`,
  `${PNPM}/isolated-vm@7.0.1/node_modules/isolated-vm/isolated-vm.js`,
  `${PNPM}/isolated-vm@7.0.1/node_modules/isolated-vm/prebuilds/linux-x64/isolated-vm.abi137.glibc.node`,
  `${PNPM}/@babel+parser@7.28.5/node_modules/@babel/parser/lib/index.js`,
  `${PNPM}/@babel+standalone-shim@1.0.0/node_modules/@babel/standalone-shim/index.js`,
];
const PRUNED = [
  `${PNPM}/tiktoken@1.0.22/node_modules/tiktoken/encoders/o200k_base.cjs`,
  `${PNPM}/tiktoken@1.0.22/node_modules/tiktoken/lite/tiktoken_bg.wasm`,
  `${PNPM}/playwright-core@1.64.0/node_modules/playwright-core/package.json`,
  `${PNPM}/playwright-core@1.65.0/node_modules/playwright-core/lib/server/index.js`,
  `${PNPM}/playwright@1.65.0/node_modules/playwright-core`,
  `${PNPM}/@playwright+test@1.65.0/node_modules/@playwright/test/index.js`,
  `${PNPM}/isolated-vm@7.0.1/node_modules/isolated-vm/prebuilds/linux-x64/isolated-vm.abi147.glibc.node`,
  `${PNPM}/isolated-vm@7.0.1/node_modules/isolated-vm/prebuilds/linux-arm64/isolated-vm.abi137.glibc.node`,
  `${PNPM}/isolated-vm@7.0.1/node_modules/isolated-vm/prebuilds/linux-arm64/isolated-vm.abi147.glibc.node`,
  `${PNPM}/isolated-vm@7.0.1/node_modules/isolated-vm/prebuilds/linux-x64/isolated-vm.abi137.musl.node`,
  `${PNPM}/isolated-vm@7.0.1/node_modules/isolated-vm/prebuilds/linux-x64/isolated-vm.abi137.glibc.node.bak`,
  `${PNPM}/isolated-vm@7.0.1/node_modules/isolated-vm/prebuilds/darwin-arm64/isolated-vm.abi137.node`,
  '../../node_modules/isolated-vm-775954ddb2422596/prebuilds/linux-arm64/isolated-vm.abi137.glibc.node',
  `${PNPM}/@babel+standalone@8.0.4/node_modules/@babel/standalone/babel.js`,
  `${PNPM}/@babel+standalone@8.0.4/node_modules/@babel/standalone/package.json`,
  '../../node_modules/@babel/standalone-5d41402abc4b2a76',
];

let tmpRoot: string;

function runScript(args: string[]): { status: number; output: string } {
  try {
    const stdout = execFileSync('node', [SCRIPT, ...args], { encoding: 'utf8', stdio: 'pipe' });
    return { status: 0, output: stdout };
  } catch (err) {
    const e = err as { status: number; stdout: string; stderr: string };
    return { status: e.status, output: `${e.stdout}${e.stderr}` };
  }
}

function writeTrace(file: string, files: string[]): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ version: 1, files }));
}

function readTrace(file: string): string[] {
  return (JSON.parse(fs.readFileSync(file, 'utf8')) as { files: string[] }).files;
}

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'prune-server-trace-'));
});

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('pruneServerTrace.mjs', () => {
  it('drops only the pruned packages from every route trace and the server trace', () => {
    const nextDir = path.join(tmpRoot, '.next');
    fs.mkdirSync(path.join(nextDir, 'standalone'), { recursive: true });
    const routeTrace = path.join(nextDir, 'server', 'pages', 'api', 'chat.js.nft.json');
    const serverTrace = path.join(nextDir, 'next-server.js.nft.json');
    writeTrace(routeTrace, [...KEPT, ...PRUNED]);
    writeTrace(serverTrace, [...PRUNED, ...KEPT]);

    const { status, output } = runScript(['--if-standalone', nextDir]);

    expect(status, output).toBe(0);
    expect(readTrace(routeTrace)).toEqual(KEPT);
    expect(readTrace(serverTrace)).toEqual(KEPT);
    expect(output).toContain(`removed ${PRUNED.length * 2} traced paths across 2 traces`);
  });

  it('leaves the standalone tree traces untouched', () => {
    const nextDir = path.join(tmpRoot, '.next');
    writeTrace(path.join(nextDir, 'server', 'pages', 'index.js.nft.json'), KEPT);
    const standaloneTrace = path.join(nextDir, 'standalone', 'apps', 'client', '.next', 'server', 'x.js.nft.json');
    writeTrace(standaloneTrace, PRUNED);

    expect(runScript(['--if-standalone', nextDir]).status).toBe(0);
    expect(readTrace(standaloneTrace)).toEqual(PRUNED);
  });

  it('still prunes a route directory that shares a name with a skipped root directory', () => {
    const nextDir = path.join(tmpRoot, '.next');
    fs.mkdirSync(path.join(nextDir, 'standalone'), { recursive: true });
    const routeTrace = path.join(nextDir, 'server', 'pages', 'api', 'cache', 'purge.js.nft.json');
    writeTrace(routeTrace, [...KEPT, ...PRUNED]);

    expect(runScript(['--if-standalone', nextDir]).status).toBe(0);
    expect(readTrace(routeTrace)).toEqual(KEPT);
  });

  it('is a no-op with --if-standalone when the build wrote no standalone output', () => {
    const nextDir = path.join(tmpRoot, '.next');
    const trace = path.join(nextDir, 'server', 'pages', 'index.js.nft.json');
    writeTrace(trace, PRUNED);

    const { status, output } = runScript(['--if-standalone', nextDir]);

    expect(status).toBe(0);
    expect(output).toContain('nothing to prune');
    expect(readTrace(trace)).toEqual(PRUNED);
  });

  describe('with --standalone-next', () => {
    const SHARED = [`${PNPM}/mongoose@8.24.8/node_modules/mongoose/index.js`, '../chunks/shared.js'];
    let nextDir: string;
    let standaloneNext: string;

    // A compiled route: its trace at the .next root, and the route file in the standalone tree.
    function writeRoute(route: string, files: string[]): string {
      const compiled = path.join(standaloneNext, 'server', `${route}.js`);
      fs.mkdirSync(path.dirname(compiled), { recursive: true });
      fs.writeFileSync(compiled, '');
      const trace = path.join(nextDir, 'server', `${route}.js.nft.json`);
      writeTrace(trace, files);
      return trace;
    }

    // Each traced path resolved against the .next root, the way OpenNext keys what it copies.
    function resolved(trace: string): string[] {
      return readTrace(trace).map(file => path.relative(nextDir, path.resolve(path.dirname(trace), file)));
    }

    function dedupe(): { status: number; output: string } {
      return runScript(['--if-standalone', nextDir, `--standalone-next=${standaloneNext}`]);
    }

    beforeEach(() => {
      nextDir = path.join(tmpRoot, 'apps', 'client', '.next');
      standaloneNext = path.join(nextDir, 'standalone', 'apps', 'client', '.next');
      fs.mkdirSync(path.join(standaloneNext, 'server'), { recursive: true });
    });

    it('keeps a file several routes trace in one of them, and every file in some route', () => {
      // The same two files, spelled from three different trace directories.
      const first = writeRoute('pages/a', ['../chunks/a.js', ...SHARED]);
      const deeper = writeRoute('pages/api/b', ['../../chunks/b.js', ...SHARED.map(file => `../${file}`)]);
      const appRoute = writeRoute('app/api/c/route', [
        '../../../chunks/c.js',
        ...SHARED.map(file => `../../../pages/${file}`),
      ]);
      const before = new Set([first, deeper, appRoute].flatMap(resolved));

      const { status, output } = dedupe();

      expect(status, output).toBe(0);
      const after = [first, deeper, appRoute].flatMap(resolved);
      expect(new Set(after)).toEqual(before);
      expect(after).toHaveLength(before.size);
      // Traces are taken in path order, so the app route is the one that keeps the shared files.
      expect(readTrace(appRoute)).toHaveLength(1 + SHARED.length);
      expect(readTrace(first)).toEqual(['../chunks/a.js']);
      expect(readTrace(deeper)).toEqual(['../../chunks/b.js']);
      expect(output).toContain('removed 0 traced paths across 3 traces');
      expect(output).toContain(`dropped ${SHARED.length * 2} repeats`);
    });

    it('never leaves a file only in a trace OpenNext may not read', () => {
      // None of these is a route in the standalone tree, and each lists the shared files from a
      // path that sorts ahead of the routes: the server's own trace, instrumentation, an app file
      // that is not a page or route, and a test route the route prune already deleted.
      const unread: Array<[string, string[]]> = [
        [path.join(nextDir, 'next-server.js.nft.json'), SHARED.map(file => `server/pages/${file}`)],
        [path.join(nextDir, 'server', 'instrumentation.js.nft.json'), SHARED.map(file => `pages/${file}`)],
        [path.join(nextDir, 'server', 'app', 'helper.js.nft.json'), SHARED.map(file => `../pages/${file}`)],
        [path.join(nextDir, 'server', 'pages', '0.test.js.nft.json'), SHARED],
      ];
      for (const [trace, files] of unread) writeTrace(trace, [...files, ...PRUNED]);
      const routes = [writeRoute('pages/a', SHARED), writeRoute('pages/z', SHARED)];

      const { status, output } = dedupe();

      expect(status, output).toBe(0);
      for (const [trace, files] of unread) expect(readTrace(trace)).toEqual(files);
      expect(readTrace(routes[0])).toEqual(SHARED);
      expect(readTrace(routes[1])).toEqual([]);
    });

    it('still drops the pruned packages, and counts each one once per trace that listed it', () => {
      const routes = [writeRoute('pages/a', [...KEPT, ...PRUNED]), writeRoute('pages/b', [...PRUNED, ...KEPT])];

      const { status, output } = dedupe();

      expect(status, output).toBe(0);
      expect(readTrace(routes[0])).toEqual(KEPT);
      expect(readTrace(routes[1])).toEqual([]);
      expect(output).toContain(`removed ${PRUNED.length * 2} traced paths across 2 traces`);
      expect(output).toContain(`dropped ${KEPT.length} repeats`);
    });

    it('fails when the standalone directory is wrong, so a moved layout cannot switch it off', () => {
      writeTrace(path.join(nextDir, 'server', 'pages', 'a.js.nft.json'), SHARED);

      const missing = runScript(['--if-standalone', nextDir, `--standalone-next=${path.join(tmpRoot, 'nowhere')}`]);
      expect(missing.status).toBe(1);
      expect(missing.output).toContain('has no server/ directory');

      // The directory exists but holds none of the routes the traces belong to.
      const noRoutes = dedupe();
      expect(noRoutes.status).toBe(1);
      expect(noRoutes.output).toContain('belongs to a route');
    });
  });

  it('fails when a standalone build has no traces, so a layout change cannot silently disable it', () => {
    const nextDir = path.join(tmpRoot, '.next');
    fs.mkdirSync(path.join(nextDir, 'server'), { recursive: true });
    fs.mkdirSync(path.join(nextDir, 'standalone'), { recursive: true });

    const { status, output } = runScript(['--if-standalone', nextDir]);

    expect(status).toBe(1);
    expect(output).toContain('no .nft.json traces');
  });
});

describe('tracedFileKey', () => {
  it('names the same file the same way from any trace directory, as path.join would', async () => {
    const { tracedFileKey } = (await import(SCRIPT)) as {
      tracedFileKey: (traceDirParts: string[], tracedPath: string) => string;
    };
    const cases: Array<[string, string]> = [
      ['server/pages/api', '../../../../../node_modules/x/a.js'],
      ['server/pages', '../chunks/a.js'],
      ['server/pages', 'a.js'],
      ['server', '../../package.json'],
      ['server/app/a', '../../../package.json'],
      ['server/pages', '../x/./y.js'],
      ['server/pages', '../x/../y.js'],
      ['server/pages', 'x//y.js'],
      ['server/pages', '../../../..a/b.js'],
      ['server/pages', '..'],
      ['server', './a.js'],
    ];
    for (const [traceDir, tracedPath] of cases) {
      expect(tracedFileKey(traceDir.split('/'), tracedPath), `${traceDir} + ${tracedPath}`).toBe(
        path.posix.join(traceDir, tracedPath)
      );
    }
  });
});

describe('the one server function the trace prune assumes', () => {
  it('takes every route: open-next.config.ts splits none into a function of its own', () => {
    // A route in its own function is packaged from its own trace alone, so a file that another
    // route's trace kept would be missing from it. Stop passing --standalone-next before adding one.
    const config = fs.readFileSync(path.join(REPO_ROOT, 'apps', 'client', 'open-next.config.ts'), 'utf8');
    expect(config).not.toMatch(/^\s*functions\s*:/m);
  });
});

// Lambda runtime -> NODE_MODULE_VERSION of the Node major it runs. A runtime bump with no entry
// here fails below, which is the prompt to point HOSTED_SERVER_PREBUILD at the new ABI.
const NODE_ABI_BY_LAMBDA_RUNTIME: Record<string, string> = { 'nodejs24.x': '137' };

describe('the isolated-vm prebuild the hosted server keeps', () => {
  it('matches the runtime and architecture infra/web.ts gives the Next server function', async () => {
    const { HOSTED_SERVER_RUNTIME, HOSTED_SERVER_PREBUILD } = (await import(SCRIPT)) as {
      HOSTED_SERVER_RUNTIME: string;
      HOSTED_SERVER_PREBUILD: string;
    };
    const web = fs.readFileSync(path.join(REPO_ROOT, 'infra', 'web.ts'), 'utf8');
    const serverStart = web.indexOf('    server: {');
    expect(serverStart, 'infra/web.ts Nextjs server block moved').toBeGreaterThan(-1);
    const serverBlock = web.slice(serverStart, web.indexOf('\n    },', serverStart));
    // `transform.server` takes full FunctionArgs, so it can set the architecture too.
    const transformStart = web.indexOf('      server: args => {');
    expect(transformStart, 'infra/web.ts transform.server moved').toBeGreaterThan(-1);
    const transformBlock = web.slice(transformStart, web.indexOf('\n      },', transformStart));
    expect(transformBlock).not.toMatch(/architecture/);

    expect(serverBlock).toContain(`runtime: '${HOSTED_SERVER_RUNTIME}'`);
    // No architecture means SST's x86_64 default; anything other than a literal 'x86_64' (arm64, or
    // a value this test cannot read) needs HOSTED_SERVER_PREBUILD revisited.
    for (const match of serverBlock.matchAll(/architecture:\s*([^,\n]+)/g)) {
      expect(match[1].trim()).toBe("'x86_64'");
    }
    expect(HOSTED_SERVER_PREBUILD).toBe(
      `linux-x64/isolated-vm.abi${NODE_ABI_BY_LAMBDA_RUNTIME[HOSTED_SERVER_RUNTIME]}.glibc.node`
    );
  });

  it('exists in the installed isolated-vm, so the prune never leaves the sandbox with no binary', async () => {
    const { HOSTED_SERVER_PREBUILD } = (await import(SCRIPT)) as { HOSTED_SERVER_PREBUILD: string };
    const clientRequire = createRequire(path.join(REPO_ROOT, 'apps', 'client', 'package.json'));
    const pkgDir = path.dirname(clientRequire.resolve('isolated-vm'));

    expect(fs.existsSync(path.join(pkgDir, 'prebuilds', HOSTED_SERVER_PREBUILD))).toBe(true);
  });
});
