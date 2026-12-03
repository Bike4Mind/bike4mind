import { spawn, type ChildProcess } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createConnection, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeSecretService } from './fakeSecretService.testHelper';
import { decodeMessage, encodeMessage, frameLength, type DBusMessage } from './message';
import { createSecretServiceKeyStore } from './secretServiceKeyStore';

/**
 * The key store against a real, private dbus-daemon (its own config, socket and policy; never the
 * machine's session bus), with the fake registered as org.freedesktop.secrets. Runs only where the
 * daemon binary is already installed.
 */
function findOnPath(binary: string): string | null {
  for (const directory of (process.env.PATH ?? '').split(delimiter)) {
    if (!directory) continue;
    try {
      accessSync(join(directory, binary), constants.X_OK);
      return join(directory, binary);
    } catch {
      // not in this directory
    }
  }
  return null;
}

const daemonBinary = process.platform === 'win32' ? null : findOnPath('dbus-daemon');
if (!daemonBinary) console.info('[dbusDaemon.test] skipped: dbus-daemon is not installed on this machine');

const uid = process.getuid?.() ?? 1000;

/** A session-type bus on its own socket in a private directory; no system config is read. */
function privateBusConfig(socketPath: string): string {
  return [
    '<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN"',
    ' "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">',
    '<busconfig>',
    '  <type>session</type>',
    `  <listen>unix:path=${socketPath}</listen>`,
    '  <auth>EXTERNAL</auth>',
    '  <policy context="default">',
    '    <allow send_destination="*"/>',
    '    <allow receive_sender="*"/>',
    '    <allow own="*"/>',
    '  </policy>',
    '</busconfig>',
    '',
  ].join('\n');
}

/** Starts the daemon and reads `--print-address` from stdout. */
async function startDaemon(
  binary: string,
  directory: string
): Promise<{ child: ChildProcess; address: string; socketPath: string }> {
  const socketPath = join(directory, 'bus');
  const configPath = join(directory, 'bus.conf');
  await writeFile(configPath, privateBusConfig(socketPath), { mode: 0o600 });
  const child = spawn(binary, [`--config-file=${configPath}`, '--nofork', '--nopidfile', '--print-address=1'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let errors = '';
  child.stderr?.on('data', (chunk: Buffer) => (errors += chunk.toString('utf8')));
  return new Promise((resolve, reject) => {
    let output = '';
    const timer = setTimeout(() => reject(new Error('dbus-daemon did not start')), 5_000);
    child.once('error', reject);
    child.once('exit', code => reject(new Error(`dbus-daemon exited with ${String(code)}: ${errors.trim()}`)));
    child.stdout?.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8');
      const line = output.split('\n')[0];
      if (output.includes('\n') && line) {
        clearTimeout(timer);
        resolve({ child, address: line.trim(), socketPath });
      }
    });
  });
}

/** Connects the fake to the daemon, owns org.freedesktop.secrets, and answers calls to it. */
function registerFake(fake: FakeSecretService, socketPath: string): Promise<Socket> {
  const socket = createConnection({ path: socketPath });
  let phase: 'auth' | 'messages' = 'auth';
  let pending = Buffer.alloc(0);
  let serial = 0;
  const send = (message: Omit<DBusMessage, 'serial'>) => socket.write(encodeMessage({ ...message, serial: ++serial }));
  const call = (member: string, signature = '', body: DBusMessage['body'] = []) =>
    send({
      type: 'method_call',
      destination: 'org.freedesktop.DBus',
      path: '/org/freedesktop/DBus',
      interface: 'org.freedesktop.DBus',
      member,
      signature,
      body,
    });

  return new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.once('close', () => reject(new Error('the bus closed the fake connection')));
    socket.on('connect', () => socket.write(`\0AUTH EXTERNAL ${Buffer.from(String(uid)).toString('hex')}\r\n`));
    socket.on('data', (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      if (phase === 'auth') {
        const end = pending.indexOf('\r\n');
        if (end < 0) return;
        const line = pending.subarray(0, end).toString('latin1');
        pending = pending.subarray(end + 2);
        if (!line.startsWith('OK ')) {
          reject(new Error(`the bus refused the fake: ${line}`));
          return;
        }
        socket.write('BEGIN\r\n');
        phase = 'messages';
        call('Hello');
        call('RequestName', 'su', ['org.freedesktop.secrets', 4]);
      }
      for (;;) {
        const length = frameLength(pending);
        if (length === null || pending.length < length) return;
        const message = decodeMessage(pending.subarray(0, length));
        pending = pending.subarray(length);
        if (message.type === 'method_return' && message.replySerial === 2) resolve(socket);
        if (message.type === 'method_call' && message.destination === 'org.freedesktop.secrets') {
          send({ ...fake.handleServiceCall(message), replySerial: message.serial, destination: message.sender });
        }
      }
    });
  });
}

describe.skipIf(!daemonBinary)('the key store through a real dbus-daemon', () => {
  let directory: string;
  let daemon: ChildProcess;
  let address: string;
  let service: Socket;
  const fake = new FakeSecretService();

  beforeAll(async () => {
    // A Unix socket path is capped near 104 bytes; a long TMPDIR would push it over.
    const base = tmpdir().length > 60 ? '/tmp' : tmpdir();
    directory = await mkdtemp(join(base, 'b4m-dbus-'));
    const started = await startDaemon(daemonBinary as string, directory);
    daemon = started.child;
    address = started.address;
    service = await registerFake(fake, started.socketPath);
  });

  afterAll(async () => {
    service?.destroy();
    daemon?.kill();
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  it('creates a key, finds it again, and reads it by id', async () => {
    const store = createSecretServiceKeyStore({
      dataDirectory: '/home/rider/.b4m/host',
      sessionBusAddress: address,
      uid,
    });
    const created = await store.obtain(new AbortController().signal);
    expect(created.state).toBe('found');
    if (created.state !== 'found') return;
    expect(await store.obtain(new AbortController().signal)).toEqual(created);
    expect(await store.read(created.keyId, new AbortController().signal)).toEqual({ state: 'found', key: created.key });
    expect(fake.items).toHaveLength(1);
  });

  it('reports a bus with no Secret Service as absent', async () => {
    const store = createSecretServiceKeyStore({ dataDirectory: '/elsewhere', sessionBusAddress: address, uid });
    service.destroy();
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(await store.obtain(new AbortController().signal)).toMatchObject({ state: 'absent' });
  });
});
