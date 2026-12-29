import { execFile } from 'node:child_process';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { writeOfflineLaunch } from './offlineLaunch';

let dir: string;
let server: Server;
let env: Record<string, string>;

const run = (file: string, args: string[]) =>
  new Promise<string>((resolve, reject) =>
    execFile(file, args, { env: { PATH: process.env.PATH, ...env } }, (error, stdout) =>
      error ? reject(error) : resolve(stdout.trim())
    )
  );

beforeAll(async () => {
  // A space and a quote, as a user's temp folder or browser path may hold.
  dir = await mkdtemp(join(tmpdir(), "b4m offline'"));
  const chrome = join(dir, 'real chrome');
  await writeFile(chrome, '#!/bin/sh\nfor arg in "$@"; do printf "%s\\n" "$arg"; done\n');
  await chmod(chrome, 0o755);
  env = await writeOfflineLaunch(dir, chrome);
  server = createServer((_request, response) => response.end('local'));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
});

afterAll(async () => {
  await new Promise(resolve => server.close(resolve));
  await rm(dir, { recursive: true, force: true });
});

describe.skipIf(process.platform === 'win32')('the offline browser', () => {
  it('puts the dead proxy last, so it wins over the one HyperFrames passes', async () => {
    const args = (
      await run(env.HYPERFRAMES_BROWSER_PATH!, [
        '--proxy-server=http://127.0.0.1:5000',
        '--proxy-bypass-list=<-loopback>;localhost:6000',
        'about:blank',
      ])
    ).split('\n');
    expect(args.filter(arg => arg.startsWith('--proxy-server=')).at(-1)).toBe('--proxy-server=http://127.0.0.1:9');
    expect(args.filter(arg => arg.startsWith('--proxy-bypass-list='))).toEqual([
      '--proxy-bypass-list=<-loopback>;localhost:6000',
    ]);
    expect(args).toContain('--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1 , EXCLUDE localhost');
  });

  it('closes loopback too when HyperFrames did not restrict it', async () => {
    const args = (await run(env.HYPERFRAMES_BROWSER_PATH!, ['about:blank'])).split('\n');
    expect(args).toContain('--proxy-bypass-list=<-loopback>');
  });
});

describe('the offline Node process', () => {
  const evaluate = (code: string) => run(process.execPath, ['--input-type=module', '-e', code]);

  it('still reaches this computer', async () => {
    const { port } = server.address() as AddressInfo;
    expect(await evaluate(`console.log(await (await fetch('http://127.0.0.1:${port}/')).text())`)).toBe('local');
  });

  it.each([
    ['fetch by name', `await fetch('https://example.com/')`],
    ['fetch by address', `await fetch('http://192.0.2.1/')`],
    ['a raw socket', `await new Promise((ok, no) => net.connect(80, '192.0.2.1').on('connect', ok).on('error', no))`],
    ['a name lookup', `await new Promise((ok, no) => lookup('example.com', e => (e ? no(e) : ok())))`],
    ['a promised lookup', `await dns.promises.resolve4('example.com')`],
  ])('refuses %s', async (_name, code) => {
    const said = await evaluate(
      `import net from 'node:net'; import dns, { lookup } from 'node:dns';
       try { ${code}; console.log('REACHED'); } catch (e) { console.log(String(e.cause?.code ?? e.code)); }`
    );
    expect(said).toBe('ERR_B4M_OFFLINE');
  });
});
