import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { acquireInstallLock } from '../../local/installLock';
import {
  HostArtifactError,
  HostArtifactRuntimeMissingError,
  hostArtifactProvider,
  isHostVersion,
  readHostArtifact,
  scriptArtifactBuilder,
} from './hostArtifact';

let root: string;

/** Writes a tarball and its manifest into `directory`, as scripts/host-artifact.cjs does. */
function writeArtifact(directory: string, version: string, content = `build ${version}`) {
  mkdirSync(directory, { recursive: true });
  const bytes = Buffer.from(content);
  writeFileSync(join(directory, 'b4m-host.tar.gz'), bytes);
  writeFileSync(
    join(directory, 'manifest.json'),
    JSON.stringify({
      schema: 1,
      version,
      entry: 'b4m-host.cjs',
      tarball: {
        file: 'b4m-host.tar.gz',
        size: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      },
      files: [{ path: 'b4m-host.cjs', size: 10 }],
    })
  );
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'b4m-artifact-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('isHostVersion', () => {
  it.each(['1.2.3', '0.2.9-dev.gabc123', '1.0.0-local.0123abc'])('accepts %s', version =>
    expect(isHostVersion(version)).toBe(true)
  );
  it.each(['', '1.2', 'v1.2.3', '1.2.3/..', "1.2.3'", '1.2.3-', '1.2.3-rc.tmp', `1.2.3-${'a'.repeat(64)}`])(
    'refuses %j',
    version => expect(isHostVersion(version)).toBe(false)
  );

  it('agrees with the packing script on every sample', () => {
    const { requireVersion } = createRequire(import.meta.url)('../../../../../scripts/host-artifact.cjs') as {
      requireVersion(version: unknown): string;
    };
    const packs = (version: string): boolean => {
      try {
        requireVersion(version);
        return true;
      } catch {
        return false;
      }
    };
    const samples = [
      '1.2.3',
      '0.2.9-dev.gabc123',
      '1.2',
      '1.2.3-',
      '1.2.3-rc.tmp',
      "1.2.3'",
      `1.2.3-${'a'.repeat(64)}`,
    ];
    for (const version of samples) expect(packs(version), version).toBe(isHostVersion(version));
  });
});

describe('readHostArtifact', () => {
  it('reads an artifact whose manifest matches the app version and the tarball', async () => {
    writeArtifact(root, '1.2.3');
    await expect(readHostArtifact(root, '1.2.3')).resolves.toMatchObject({
      version: '1.2.3',
      tarballPath: join(root, 'b4m-host.tar.gz'),
      size: 11,
    });
  });

  it('refuses an artifact built at another version', async () => {
    writeArtifact(root, '1.2.2');
    await expect(readHostArtifact(root, '1.2.3')).rejects.toThrow('version 1.2.2, not 1.2.3');
  });

  it('refuses a tarball that does not match its manifest', async () => {
    writeArtifact(root, '1.2.3');
    writeFileSync(join(root, 'b4m-host.tar.gz'), 'build 1.2.4');
    await expect(readHostArtifact(root, '1.2.3')).rejects.toThrow('does not match its manifest');
  });

  it('ignores the Node runtime entry a packaged app adds, whatever its shape', async () => {
    const { packHostArtifact } = createRequire(import.meta.url)('../../../../../scripts/host-artifact.cjs') as {
      packHostArtifact(options: { sourceDir: string; version: string; outDir: string; node?: unknown }): unknown;
    };
    const source = join(root, 'build');
    mkdirSync(source);
    writeFileSync(join(source, 'b4m-host.cjs'), 'console.log("host");\n');
    const read = async (name: string, node?: unknown) => {
      const outDir = join(root, name);
      packHostArtifact({ sourceDir: source, version: '1.2.3', outDir, node });
      const { tarballPath, ...artifact } = await readHostArtifact(outDir, '1.2.3');
      expect(tarballPath).toBe(join(outDir, 'b4m-host.tar.gz'));
      return artifact;
    };
    const plain = await read('plain');
    expect(
      await read('with-node', {
        version: '24.22.3',
        platform: 'darwin-arm64',
        archiveSha256: 'a'.repeat(64),
        binarySha256: 'b'.repeat(64),
      })
    ).toEqual(plain);

    // A later app may change the entry's shape; a reader that predates it must still install.
    const manifestPath = join(root, 'with-node', 'manifest.json');
    const manifest: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'));
    writeFileSync(manifestPath, JSON.stringify({ ...(manifest as object), node: { schema: 2, binaries: [] } }));
    await expect(readHostArtifact(join(root, 'with-node'), '1.2.3')).resolves.toMatchObject(plain);
  });

  it('refuses a missing or malformed manifest', async () => {
    await expect(readHostArtifact(root, '1.2.3')).rejects.toBeInstanceOf(HostArtifactError);
    writeFileSync(join(root, 'manifest.json'), '{"schema":2}');
    await expect(readHostArtifact(root, '1.2.3')).rejects.toThrow('not a host program manifest');
  });
});

describe('hostArtifactProvider', () => {
  it('reads a packaged app artifact from its resources once', async () => {
    writeArtifact(join(root, 'host'), '1.2.3');
    const provide = hostArtifactProvider({ packaged: true, resourcesPath: root }, '1.2.3');
    const first = await provide();
    rmSync(join(root, 'host'), { recursive: true });
    await expect(provide()).resolves.toBe(first);
  });

  it('tries a failed packaged read again', async () => {
    const provide = hostArtifactProvider({ packaged: true, resourcesPath: root }, '1.2.3');
    await expect(provide()).rejects.toBeInstanceOf(HostArtifactError);
    writeArtifact(join(root, 'host'), '1.2.3');
    await expect(provide()).resolves.toMatchObject({ version: '1.2.3' });
  });

  it('builds a source run artifact at the run version, one build at a time', async () => {
    let builds = 0;
    const build = vi.fn(async (version: string) => {
      builds += 1;
      writeArtifact(join(root, 'out', 'host-artifact'), version, `build ${version} #${builds}`);
    });
    const provide = hostArtifactProvider({ packaged: false, appPath: root, build }, '0.2.9-dev.gabc');

    const [first, second] = await Promise.all([provide(), provide()]);
    expect(first).toBe(second);
    expect(build).toHaveBeenCalledTimes(1);
    expect(build).toHaveBeenCalledWith('0.2.9-dev.gabc');

    await provide();
    expect(build).toHaveBeenCalledTimes(2);
  });

  it('runs one build for two providers on the same source, as the SSH and local hosts are', async () => {
    let concurrent = 0;
    let most = 0;
    const build = vi.fn(async (version: string) => {
      concurrent += 1;
      most = Math.max(most, concurrent);
      await new Promise(resolve => setTimeout(resolve, 20));
      writeArtifact(join(root, 'out', 'host-artifact'), version);
      concurrent -= 1;
    });
    const source = { packaged: false as const, appPath: root, build };
    const ssh = hostArtifactProvider(source, '1.2.3');
    const local = hostArtifactProvider(source, '1.2.3');

    const [fromSsh, fromLocal] = await Promise.all([ssh(), local()]);
    expect(fromSsh).toBe(fromLocal);
    expect(build).toHaveBeenCalledTimes(1);
    expect(most).toBe(1);
    expect(readdirSync(join(root, 'out')).sort()).toEqual(['host-artifact']);
  });

  it('waits for a build another process holds the lock for', async () => {
    mkdirSync(join(root, 'out'));
    const lock = await acquireInstallLock(join(root, 'out', 'host-artifact.lock'), { token: 'other', waitMs: 0 });
    const build = vi.fn(async (version: string) => writeArtifact(join(root, 'out', 'host-artifact'), version));
    const provided = hostArtifactProvider({ packaged: false, appPath: root, build }, '1.2.3')();
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(build).not.toHaveBeenCalled();
    await lock.release();
    await expect(provided).resolves.toMatchObject({ version: '1.2.3' });
    expect(build).toHaveBeenCalledTimes(1);
  });

  it('fails clearly when the source run build fails', async () => {
    const build = vi.fn(async () => {
      throw new HostArtifactError('Building the host program failed (exit 1): boom');
    });
    const provide = hostArtifactProvider({ packaged: false, appPath: root, build }, '1.2.3');
    await expect(provide()).rejects.toThrow('boom');
    await expect(provide()).rejects.toThrow('boom');
    expect(build).toHaveBeenCalledTimes(2);
  });
});

describe('scriptArtifactBuilder', () => {
  let directory: string;
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'b4m-builder-'));
  });
  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  /** Stands in for Electron-as-Node: records its arguments and exits with `code`. */
  function fakeNode(code: number): string {
    const path = join(directory, 'node');
    writeFileSync(path, `#!/bin/sh\nprintf '%s\\n' "$@" > "${join(directory, 'args')}"\nexit ${code}\n`, {
      mode: 0o755,
    });
    return path;
  }
  const args = () => readFileSync(join(directory, 'args'), 'utf8').trim().split('\n');

  it.skipIf(process.platform === 'win32')('builds as before unless asked for the runtime', async () => {
    await scriptArtifactBuilder(directory, fakeNode(0))('1.2.3');
    expect(args()).toEqual([join(directory, 'scripts', 'host-artifact.cjs'), 'build', '--version', '1.2.3']);
    await scriptArtifactBuilder(directory, fakeNode(0), { nodeRuntime: true })('1.2.3');
    expect(args()).toEqual([
      join(directory, 'scripts', 'host-artifact.cjs'),
      'build',
      '--version',
      '1.2.3',
      '--node-runtime',
    ]);
  });

  it.skipIf(process.platform === 'win32')(
    'reports a runtime it could not prepare apart from other failures',
    async () => {
      const missing = await scriptArtifactBuilder(directory, fakeNode(3), { nodeRuntime: true })('1.2.3').catch(
        (error: unknown) => error
      );
      expect(missing).toBeInstanceOf(HostArtifactRuntimeMissingError);
      const failed = await scriptArtifactBuilder(directory, fakeNode(1))('1.2.3').catch((error: unknown) => error);
      expect(failed).toBeInstanceOf(HostArtifactError);
      expect(failed).not.toBeInstanceOf(HostArtifactRuntimeMissingError);
    }
  );
});
