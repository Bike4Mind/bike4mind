import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DesktopKnownHosts, type DesktopKnownHost, type KnownHostsFs } from './desktopKnownHosts';
import { knownHostsName } from './hostKeyCapture';

const KEY = 'AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl';
const entry = (overrides: Partial<DesktopKnownHost> = {}): DesktopKnownHost => ({
  hostId: 'h1',
  name: '[example-host]:2222',
  keyType: 'ssh-ed25519',
  publicKey: KEY,
  ...overrides,
});

let directory = '';
let written: string[] = [];
/** The real file system, with every path this module writes or renames onto recorded. */
const recordingFs: KnownHostsFs = {
  ...fs,
  writeFile: ((path: Parameters<typeof fs.writeFile>[0], ...rest: [never, never]) => {
    written.push(String(path));
    return fs.writeFile(path, ...rest);
  }) as KnownHostsFs['writeFile'],
  rename: async (from, to) => {
    written.push(String(to));
    return fs.rename(from, to);
  },
};

beforeEach(async () => {
  directory = await fs.mkdtemp(join(tmpdir(), 'b4m-known-hosts-'));
  written = [];
});
afterEach(async () => {
  await fs.rm(directory, { recursive: true, force: true });
});

describe('DesktopKnownHosts', () => {
  it('records a trusted key as a known_hosts line ssh reads, owner-only, tagged with its host', async () => {
    const knownHosts = new DesktopKnownHosts(join(directory, 'known_hosts'), recordingFs);
    await knownHosts.add(entry());
    await knownHosts.add(entry());
    expect(await fs.readFile(knownHosts.path, 'utf8')).toBe(
      `[example-host]:2222 ssh-ed25519 ${KEY} b4m-desktop-host=h1\n`
    );
    expect((await fs.stat(knownHosts.path)).mode & 0o777).toBe(0o600);
    expect(await knownHosts.entries()).toEqual([entry()]);
  });

  it("writes nowhere but its own folder: never the user's known_hosts", async () => {
    const knownHosts = new DesktopKnownHosts(join(directory, 'known_hosts'), recordingFs);
    await knownHosts.add(entry());
    const staged = await knownHosts.stage({ name: 'example-host', keyType: 'ssh-ed25519', publicKey: KEY });
    await staged.discard();
    await knownHosts.moveHost('h1', 'h2');
    await knownHosts.removeHost('h2');
    expect(written.length).toBeGreaterThan(0);
    for (const path of written) expect(path.startsWith(`${directory}/`)).toBe(true);
    expect(written.some(path => path.includes('.ssh'))).toBe(false);
  });

  it("removes only the removed host's keys, and moves a merged host's keys to the host it joined", async () => {
    const knownHosts = new DesktopKnownHosts(join(directory, 'known_hosts'));
    await knownHosts.add(entry());
    await knownHosts.add(entry({ hostId: 'h2' }));
    await knownHosts.add(entry({ hostId: 'h3', name: 'example-other' }));
    await knownHosts.removeHost('h1');
    expect((await knownHosts.entries()).map(line => line.hostId)).toEqual(['h2', 'h3']);
    await knownHosts.moveHost('h3', 'h2');
    expect((await knownHosts.entries()).map(line => line.hostId)).toEqual(['h2', 'h2']);
  });

  it('stages one key in a file of its own and removes it after', async () => {
    const knownHosts = new DesktopKnownHosts(join(directory, 'known_hosts'));
    const staged = await knownHosts.stage({ name: 'example-host', keyType: 'ssh-ed25519', publicKey: KEY });
    expect(await fs.readFile(staged.path, 'utf8')).toBe(`example-host ssh-ed25519 ${KEY} b4m-desktop-host=staged\n`);
    expect((await fs.stat(staged.path)).mode & 0o777).toBe(0o600);
    await staged.discard();
    await expect(fs.stat(staged.path)).rejects.toThrow();
    expect(await knownHosts.entries()).toEqual([]);
  });

  it.each([
    ['a name with a space', entry({ name: 'example host' })],
    ['a name with a pattern', entry({ name: '*' })],
    ['a key that is not base64', entry({ publicKey: 'not base64!' })],
    ['a host id with a space', entry({ hostId: 'h 1' })],
  ])('refuses %s rather than write a line ssh would read differently', async (_what, bad) => {
    const knownHosts = new DesktopKnownHosts(join(directory, 'known_hosts'));
    await expect(knownHosts.add(bad)).rejects.toThrow();
    expect(await knownHosts.entries()).toEqual([]);
  });

  it('ignores lines it did not write, and keeps them as they were when it rewrites the file', async () => {
    const path = join(directory, 'known_hosts');
    const foreign = `example-host ssh-ed25519 ${KEY}\n# a comment\n${'x'.repeat(10)}\n`;
    await fs.writeFile(path, foreign);
    const knownHosts = new DesktopKnownHosts(path);
    expect(await knownHosts.entries()).toEqual([]);
    await knownHosts.add(entry());
    await knownHosts.add(entry({ hostId: 'h2', name: 'example-other' }));
    await knownHosts.removeHost('h1');
    expect(await fs.readFile(path, 'utf8')).toBe(`${foreign}example-other ssh-ed25519 ${KEY} b4m-desktop-host=h2\n`);
    expect((await fs.stat(path)).mode & 0o777).toBe(0o600);
  });

  it("removes a host's lines exactly, by its tag, not by name or key", async () => {
    const knownHosts = new DesktopKnownHosts(join(directory, 'known_hosts'));
    await knownHosts.add(entry({ hostId: 'h1' }));
    await knownHosts.add(entry({ hostId: 'h10' }));
    await knownHosts.removeHost('h1');
    expect(await fs.readFile(knownHosts.path, 'utf8')).toBe(
      `[example-host]:2222 ssh-ed25519 ${KEY} b4m-desktop-host=h10\n`
    );
  });

  it('names a host as ssh looks it up', () => {
    expect(knownHostsName('example-host', 22)).toBe('example-host');
    expect(knownHostsName('example-host', 2222)).toBe('[example-host]:2222');
    expect(knownHostsName('2001:db8::1', 2222)).toBe('[2001:db8::1]:2222');
  });
});
