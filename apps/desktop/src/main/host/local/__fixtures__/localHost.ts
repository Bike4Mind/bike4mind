import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { constants as fsConstants } from 'node:fs';
import { access, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer, type Server } from 'node:net';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { LOCK_FILE_NAME, SOCKET_FILE_NAME } from '../../../../host/headless/daemonFiles';
import type { HostArtifact } from '../../remote/install/hostArtifact';
import type { SpawnRuntime } from '../runtimeProcess';

type NodeEntry = { version: string; platform: string; archiveSha256: string; binarySha256: string };
type PackHostArtifact = (options: { sourceDir: string; version: string; outDir: string; node?: NodeEntry }) => unknown;

// The real packer, so the tests read exactly what packaging writes.
const { packHostArtifact } = createRequire(import.meta.url)('../../../../../scripts/host-artifact.cjs') as {
  packHostArtifact: PackHostArtifact;
};

export const sha256 = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex');

/**
 * A host program whose `version` prints its version and whose `stop` removes the daemon lock (the
 * daemon a test fakes with `fakeDaemon`), writing which version stopped it.
 */
const FIXTURE_HEADER = '// b4m-host fixture ';

function entryScript(version: string): string {
  return [
    `${FIXTURE_HEADER}${JSON.stringify({ version })}`,
    `const fs = require('fs'), path = require('path');`,
    `const [command, ...rest] = process.argv.slice(2);`,
    `const dataDir = rest[rest.indexOf('--data-dir') + 1];`,
    `if (command === 'version') { console.log(${JSON.stringify(version)}); process.exit(0); }`,
    `if (command === 'stop') {`,
    `  fs.rmSync(path.join(dataDir, ${JSON.stringify(LOCK_FILE_NAME)}), { force: true });`,
    `  fs.writeFileSync(path.join(dataDir, 'stopped-by'), ${JSON.stringify(version)});`,
    `  process.exit(0);`,
    `}`,
    `process.exit(1);`,
  ].join('\n');
}

export type LocalHostFixture = {
  /** Holds everything below; short, since the daemon socket path has a length cap. */
  base: string;
  /** The installer's root, like `~/.b4m/host`. */
  root: string;
  /** Like the app's `node-runtime` resource. */
  runtimeDirectory: string;
  /** The shipped runtime: a stand-in that runs this Node, or the real binary when asked. */
  runtime: string;
  /** Packs a build of `version` (a fixture entry, or `sourceDir`) with a manifest naming the shipped runtime. */
  artifact(version: string, options?: { node?: Partial<NodeEntry> | null; sourceDir?: string }): Promise<HostArtifact>;
  dispose(): Promise<void>;
};

/**
 * A temporary root and runtime resource. By default the runtime is a tiny script that execs this
 * Node, so a test copies and hashes a few bytes; `realRuntime` copies the actual Node binary.
 */
export async function localHostFixture(options: { realRuntime?: boolean } = {}): Promise<LocalHostFixture> {
  const base = await mkdtemp('/tmp/b4ml-');
  const root = join(base, 'host');
  const runtimeDirectory = join(base, 'node-runtime');
  const runtime = join(runtimeDirectory, 'node');
  await mkdir(runtimeDirectory);
  if (options.realRuntime) await writeFile(runtime, await readFile(process.execPath));
  else await writeFile(runtime, `#!/bin/sh\nexec '${process.execPath}' "$@"\n`);
  await chmod(runtime, 0o755);
  await writeFile(join(runtimeDirectory, 'LICENSE'), 'license\n');

  return {
    base,
    root,
    runtimeDirectory,
    runtime,
    artifact: async (version, artifactOptions = {}) => {
      const id = randomBytes(4).toString('hex');
      const outDir = join(base, `art-${version}-${id}`);
      let sourceDir = artifactOptions.sourceDir;
      if (sourceDir === undefined) {
        sourceDir = join(base, `src-${version}-${id}`);
        await mkdir(join(sourceDir, 'lib'), { recursive: true });
        await writeFile(join(sourceDir, 'b4m-host.cjs'), entryScript(version));
        await writeFile(join(sourceDir, 'lib', 'chunk.js'), `module.exports = ${JSON.stringify(id)};\n`);
      }
      const node =
        artifactOptions.node === null
          ? undefined
          : {
              version: '24.0.0',
              platform: `${process.platform}-${process.arch}`,
              archiveSha256: sha256('archive'),
              binarySha256: sha256(await readFile(runtime).catch(() => Buffer.alloc(0))),
              ...artifactOptions.node,
            };
      packHostArtifact({ sourceDir, version, outDir, node });
      const tarballPath = join(outDir, 'b4m-host.tar.gz');
      const bytes = await readFile(tarballPath);
      return { version, tarballPath, size: bytes.length, sha256: sha256(bytes) };
    },
    dispose: () => rm(base, { recursive: true, force: true }),
  };
}

/**
 * A daemon of `version` as inspectDaemon sees one: this process's pid in the lock and a socket
 * that accepts connections. The fake entry's `stop` removes the lock.
 */
export async function fakeDaemon(root: string, version: string): Promise<{ close(): Promise<void> }> {
  await mkdir(root, { recursive: true });
  const server: Server = createServer(socket => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(join(root, SOCKET_FILE_NAME), resolve);
  });
  await writeFile(
    join(root, LOCK_FILE_NAME),
    `${JSON.stringify({ pid: process.pid, version, startedAt: Date.now() })}\n`
  );
  return { close: () => new Promise<void>(resolve => server.close(() => resolve())) };
}

export type RuntimeSpawn = { command: string; args: readonly string[]; options: SpawnOptions };

/**
 * Stands in for the pinned runtime running a fixture entry, in process: a runtime that is not an
 * executable file fails to start as spawn would (ENOENT, EACCES), and the entry's `version` and
 * `stop` behave as entryScript's do. Records every call in `calls`. Real processes run in the
 * repo-lane tests.
 */
export function fakeRuntimeSpawn(calls: RuntimeSpawn[] = []): SpawnRuntime {
  const fake = (command: string, args: readonly string[], options: SpawnOptions): ChildProcess => {
    calls.push({ command, args, options });
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const child = Object.assign(new EventEmitter(), { stdout, stderr, pid: process.pid, kill: () => true });
    const finish = (code: number, out = '') => {
      stdout.end(out);
      stderr.end();
      setImmediate(() => child.emit('close', code, null));
    };
    void (async () => {
      try {
        await access(command, fsConstants.X_OK);
      } catch (error) {
        child.emit('error', error);
        return;
      }
      const [entry, subcommand, ...rest] = args;
      const source = await readFile(entry ?? '', 'utf8').catch(() => null);
      const header = source?.split('\n')[0];
      if (!header?.startsWith(FIXTURE_HEADER)) return finish(1);
      const { version } = JSON.parse(header.slice(FIXTURE_HEADER.length)) as { version: string };
      if (subcommand === 'version') return finish(0, `${version}\n`);
      if (subcommand === 'stop') {
        const dataDir = rest[rest.indexOf('--data-dir') + 1] ?? '';
        await rm(join(dataDir, LOCK_FILE_NAME), { force: true });
        await writeFile(join(dataDir, 'stopped-by'), version);
        return finish(0);
      }
      return finish(1);
    })();
    return child as unknown as ChildProcess;
  };
  // spawn's overloads cannot be implemented by one function; the fake serves the one call shape runRuntime uses.
  return fake as unknown as SpawnRuntime;
}
