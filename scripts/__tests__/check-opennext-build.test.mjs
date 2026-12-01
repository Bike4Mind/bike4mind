import { describe, it, expect, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseOpenNextVersion,
  openNextBuildCommand,
  bundleSize,
  lambdaBundles,
  hasDefaultBundle,
  findOversized,
  missingTracedFiles,
  parseInitImport,
  serverInitImportProblem,
  LAMBDA_UNZIPPED_LIMIT_BYTES,
} from '../check-opennext-build.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const dirs = [];
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop(), { recursive: true, force: true });
});

describe('parseOpenNextVersion', () => {
  it('reads the pinned version out of infra/web.ts', () => {
    const source = fs.readFileSync(path.join(repoRoot, 'infra/web.ts'), 'utf8');
    expect(parseOpenNextVersion(source)).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it('reads the pin as a property or as a constant', () => {
    expect(parseOpenNextVersion("{ openNextVersion: '4.1.8' }")).toBe('4.1.8');
    expect(parseOpenNextVersion("const openNextVersion = '4.1.8';\nnew X({ openNextVersion })")).toBe('4.1.8');
  });

  it('throws when the pin is missing or not a literal', () => {
    expect(() => parseOpenNextVersion('new sst.aws.Nextjs("x", {})')).toThrow(/found 0/);
    expect(() => parseOpenNextVersion('openNextVersion: OPEN_NEXT,')).toThrow(/found 0/);
  });

  it('throws when there is more than one pin to choose from', () => {
    expect(() => parseOpenNextVersion("openNextVersion: '4.1.8',\nopenNextVersion: '4.1.9',")).toThrow(/found 2/);
  });
});

describe('openNextBuildCommand', () => {
  it('uses the @opennextjs/aws package name after 3.1.3, as sst does', () => {
    expect(openNextBuildCommand('4.1.8')).toBe('npx --prefix "$(mktemp -d)" --yes @opennextjs/aws@4.1.8 build');
    expect(openNextBuildCommand('3.1.4')).toBe('npx --prefix "$(mktemp -d)" --yes @opennextjs/aws@3.1.4 build');
    expect(openNextBuildCommand('3.1.3')).toBe('npx --prefix "$(mktemp -d)" --yes open-next@3.1.3 build');
  });

  it('is the command infra/web.ts gives the Nextjs component, from the one pin', () => {
    const source = fs.readFileSync(path.join(repoRoot, 'infra/web.ts'), 'utf8');
    expect(source).toMatch(/^\s*openNextVersion,$/m);
    expect(source).toMatch(/^\s*buildCommand: openNextBuildCommand\(openNextVersion\),$/m);
    expect(source.match(/\bbuildCommand\b/g)).toHaveLength(1);
  });

  it('points npx at a new empty directory and leaves the working directory alone', () => {
    const marker = fs.mkdtempSync(path.join(os.tmpdir(), 'opennext-command-'));
    dirs.push(marker);
    // Same shell line with npx swapped for a recorder, so the test needs no network.
    const recorder = path.join(marker, 'npx');
    fs.writeFileSync(
      recorder,
      '#!/bin/sh\nprintf "%s\\n" "$PWD" "$@" > "$RECORD"\nls -A "$2" | wc -l | tr -d " " >> "$RECORD"\n',
      { mode: 0o755 }
    );
    const record = path.join(marker, 'record');
    const result = spawnSync(openNextBuildCommand('4.1.8'), {
      cwd: repoRoot,
      shell: true,
      env: { ...process.env, PATH: `${marker}${path.delimiter}${process.env.PATH}`, RECORD: record },
    });
    expect(result.status).toBe(0);
    const [cwd, flag, prefix, ...rest] = fs.readFileSync(record, 'utf8').trim().split('\n');
    dirs.push(prefix);
    expect(fs.realpathSync(cwd)).toBe(fs.realpathSync(repoRoot));
    expect(flag).toBe('--prefix');
    expect(path.isAbsolute(prefix)).toBe(true);
    expect(fs.statSync(prefix).isDirectory()).toBe(true);
    expect(rest).toEqual(['--yes', '@opennextjs/aws@4.1.8', 'build', '0']);
  });

  it('rejects anything that is not an exact version', () => {
    expect(() => openNextBuildCommand('^4.1.8')).toThrow(/exact/);
    expect(() => openNextBuildCommand('latest')).toThrow(/exact/);
  });
});

describe('bundleSize', () => {
  it('counts file bytes, follows file symlinks, and reports skipped directory and dangling links', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opennext-size-'));
    dirs.push(root);
    fs.mkdirSync(path.join(root, 'bundle/nested'), { recursive: true });
    fs.mkdirSync(path.join(root, 'outside'));
    fs.writeFileSync(path.join(root, 'bundle/a.js'), 'x'.repeat(100));
    fs.writeFileSync(path.join(root, 'bundle/nested/b.js'), 'x'.repeat(50));
    fs.writeFileSync(path.join(root, 'outside/c.js'), 'x'.repeat(1000));
    fs.symlinkSync(path.join(root, 'outside/c.js'), path.join(root, 'bundle/c.js'));
    fs.symlinkSync(path.join(root, 'outside'), path.join(root, 'bundle/linked-dir'));
    fs.symlinkSync(path.join(root, 'outside/missing.js'), path.join(root, 'bundle/dangling.js'));

    expect(bundleSize(path.join(root, 'bundle'))).toEqual({ bytes: 1150, files: 3, directoryLinks: 1, brokenLinks: 1 });
  });
});

describe('hasDefaultBundle', () => {
  it('requires the server function bundle, not just any bundle', () => {
    expect(hasDefaultBundle([{ name: 'default', bundle: 'a' }])).toBe(true);
    expect(hasDefaultBundle([{ name: 'imageOptimizer', bundle: 'b' }])).toBe(false);
    expect(hasDefaultBundle([])).toBe(false);
  });
});

describe('findOversized', () => {
  it('treats exactly the limit as fitting and one byte over as oversized', () => {
    const sizes = [
      { name: 'atLimit', bytes: LAMBDA_UNZIPPED_LIMIT_BYTES },
      { name: 'overByOne', bytes: LAMBDA_UNZIPPED_LIMIT_BYTES + 1 },
      { name: 'small', bytes: 1 },
    ];
    expect(findOversized(sizes).map(size => size.name)).toEqual(['overByOne']);
  });

  it('uses the 250 MiB Lambda limit by default and accepts an override', () => {
    expect(LAMBDA_UNZIPPED_LIMIT_BYTES).toBe(250 * 1024 * 1024);
    expect(findOversized([{ name: 'x', bytes: 11 }], 10)).toHaveLength(1);
  });
});

describe('missingTracedFiles', () => {
  it('reports a traced file the standalone tree has and the bundle lacks, and nothing else', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opennext-traced-'));
    dirs.push(root);
    const standaloneNextDir = path.join(root, 'standalone/apps/client/.next');
    const bundleNextDir = path.join(root, 'bundle/apps/client/.next');
    const write = (base, file) => {
      fs.mkdirSync(path.dirname(path.join(base, file)), { recursive: true });
      fs.writeFileSync(path.join(base, file), '');
    };
    const copied = ['server/chunks/a.js', '../../../node_modules/.pnpm/x@1.0.0/node_modules/x/index.js'];
    const dropped = ['server/chunks/gone.js', '../../../node_modules/.pnpm/y@1.0.0/node_modules/y/index.js'];
    // Left out by OpenNext itself, absent from the standalone tree, or a plain directory there.
    const expectedAbsent = [
      '../../../node_modules/.pnpm/sharp@0.35.5/node_modules/sharp/lib/index.js',
      '../../../node_modules/.pnpm/@esbuild+darwin-arm64@0.27.2/node_modules/@esbuild/darwin-arm64/bin/esbuild',
    ];
    for (const file of [...copied, ...dropped, ...expectedAbsent]) write(standaloneNextDir, file);
    for (const file of copied) write(bundleNextDir, file);
    fs.mkdirSync(path.join(standaloneNextDir, 'server/a-directory'), { recursive: true });
    fs.symlinkSync('nowhere', path.join(standaloneNextDir, 'server/dangling'));
    fs.symlinkSync('nowhere', path.join(bundleNextDir, 'server/dangling'));

    const files = new Set([
      ...copied,
      ...dropped,
      ...expectedAbsent,
      'server/a-directory',
      'server/dangling',
      'server/never-built.js',
    ]);
    expect(missingTracedFiles({ files, standaloneNextDir, bundleNextDir })).toEqual(dropped);
  });
});

describe('parseInitImport', () => {
  it('reads the file infra/nextServerInit.ts loads during Lambda init', () => {
    const source = fs.readFileSync(path.join(repoRoot, 'infra/nextServerInit.ts'), 'utf8');
    expect(parseInitImport(source)).toBe('index.mjs');
  });

  it('throws when there is not exactly one init import', () => {
    expect(() => parseInitImport("export const X = 'outer:await import(BUNDLE);';")).toThrow(/found 0/);
    expect(() => parseInitImport('outer:await import("./a.mjs");\nouter:await import("./b.mjs");')).toThrow(/found 2/);
  });
});

describe('serverInitImportProblem', () => {
  const bundleWith = (...files) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opennext-handler-'));
    dirs.push(dir);
    for (const file of files) fs.writeFileSync(path.join(dir, file), '');
    return dir;
  };

  it('passes when the handler is index.handler and the bundle has index.mjs', () => {
    expect(serverInitImportProblem({ handler: 'index.handler' }, bundleWith('index.mjs'), 'index.mjs')).toBeUndefined();
  });

  it('fails on another handler and names infra/nextServerInit.ts', () => {
    const problem = serverInitImportProblem({ handler: 'server.handler' }, bundleWith('server.mjs'), 'index.mjs');
    expect(problem).toMatch(/handler is "server\.handler".*needs "index\.handler"/);
    expect(problem).toContain('infra/nextServerInit.ts');
  });

  it('fails when the imported file is missing from the bundle', () => {
    expect(serverInitImportProblem({ handler: 'index.handler' }, bundleWith(), 'index.mjs')).toMatch(
      /index\.mjs, which infra\/nextServerInit\.ts imports during Lambda init, is missing/
    );
  });

  it('fails when SST would resolve the handler to a different file than the init import', () => {
    expect(
      serverInitImportProblem({ handler: 'index.handler' }, bundleWith('index.js', 'index.mjs'), 'index.mjs')
    ).toMatch(/SST's wrapper will import \.\/index\.js/);
  });
});

describe('lambdaBundles', () => {
  it('lists every origin and additional function that ships a bundle', () => {
    const output = {
      origins: {
        s3: { type: 's3', originPath: '_assets' },
        default: { type: 'function', bundle: '.open-next/server-functions/default' },
        imageOptimizer: { type: 'function', bundle: '.open-next/image-optimization-function' },
      },
      additionalProps: {
        disableIncrementalCache: false,
        revalidationFunction: { bundle: '.open-next/revalidation-function' },
      },
    };
    expect(lambdaBundles(output).map(b => b.name)).toEqual(['default', 'imageOptimizer', 'revalidationFunction']);
  });
});
