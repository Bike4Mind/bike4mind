import { rmSync } from 'node:fs';
import { chmod, mkdtemp, readdir, rm } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * The host end of the Linux sandbox's way out (sandboxBubblewrap.ts): a Unix socket that hands each connection to
 * the proxy's loopback port. The proxy still sees an ordinary client, so its per-call login, allowlist and log are
 * the ones the macOS route uses. The socket sits in a private folder and is mounted only into a proxied call.
 */
export type ProxyBridge = { socketPath: string; close: () => Promise<void> };

/**
 * A Unix socket path must fit `sun_path`: 104 bytes on macOS, 108 on Linux. Below the temp folder go the folder name
 * (up to 25 bytes with a pid) and `/proxy.sock` (11).
 */
const MAX_FOLDER_PATH = 60;
const FOLDER_PREFIX = 'b4m-proxy-';

/** The temp folder when it is short enough for a socket path, else `/tmp`: a long `TMPDIR` would make `listen` fail. */
function socketParent(): string {
  const temp = tmpdir();
  return Buffer.byteLength(temp) <= MAX_FOLDER_PATH ? temp : '/tmp';
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Removes the folders of bridges whose app process is gone (a crash or a kill never reaches `close`). */
async function sweepStale(parent: string): Promise<void> {
  const names = await readdir(parent).catch(() => [] as string[]);
  await Promise.all(
    names.map(async name => {
      const pid = new RegExp(`^${FOLDER_PREFIX}(\\d+)-`).exec(name)?.[1];
      if (pid && Number(pid) !== process.pid && !isRunning(Number(pid))) {
        await rm(join(parent, name), { recursive: true, force: true }).catch(() => undefined);
      }
    })
  );
}

export async function startProxyBridge(proxyPort: number): Promise<ProxyBridge> {
  const parent = socketParent();
  await sweepStale(parent);
  // mkdtemp makes the folder 0700, so only this user can reach the socket inside it.
  const directory = await mkdtemp(join(parent, `${FOLDER_PREFIX}${process.pid}-`));
  const socketPath = join(directory, 'proxy.sock');
  const sockets = new Set<net.Socket>();
  const server = net.createServer(client => {
    const upstream = net.connect({ host: '127.0.0.1', port: proxyPort });
    sockets.add(client).add(upstream);
    const end = (): void => {
      client.destroy();
      upstream.destroy();
      sockets.delete(client);
      sockets.delete(upstream);
    };
    client.on('error', end).on('close', end);
    upstream.on('error', end).on('close', end);
    client.pipe(upstream);
    upstream.pipe(client);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, () => {
        server.off('error', reject);
        resolve();
      });
    });
    await chmod(socketPath, 0o600);
  } catch (error) {
    server.close();
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
  // The commands it serves keep the process alive; the bridge alone must not hold a headless host open.
  server.unref();
  // A quit never awaits `close`, so the folder is removed synchronously as the process ends.
  const removeOnExit = (): void => rmSync(directory, { recursive: true, force: true });
  process.once('exit', removeOnExit);
  return {
    socketPath,
    close: async () => {
      process.off('exit', removeOnExit);
      for (const socket of sockets) socket.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    },
  };
}
