import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { SshHostRoute } from '@shared/sshTarget';
import { isValidSshAlias } from './sshCommand';
import {
  encodeSshHostsFile,
  parseSshHostsFile,
  sshHostsFile,
  UNREADABLE_COPY_SUFFIX,
  type SshHostRecord,
} from './sshHostsFile';

const aliasRoute = (alias: string): SshHostRoute => ({ source: 'sshConfigAlias', alias });
const manualRoute: SshHostRoute = { source: 'manual', target: { host: 'example-host', user: 'dev', port: 2222 } };

const host = (overrides: Partial<SshHostRecord> = {}): SshHostRecord => ({
  id: 'h1',
  reportedHostId: 'machine-a',
  routes: [aliasRoute('devbox')],
  enabled: true,
  lastSeenAt: 42,
  installConsent: false,
  ...overrides,
});

const stored = (record: SshHostRecord) => {
  const { routes, ...rest } = record;
  return { ...rest, aliases: routes.flatMap(route => (route.source === 'sshConfigAlias' ? [route.alias] : [])) };
};

/** The reader of builds that only know aliases, as it shipped: what a downgrade or rollback runs. */
function readAsAliasOnlyBuild(value: unknown) {
  const record = z.object({
    id: z.string().min(1),
    reportedHostId: z.string().min(1).nullable(),
    aliases: z.array(z.string().refine(isValidSshAlias)),
    enabled: z.boolean(),
    lastSeenAt: z.number().nullable(),
    installConsent: z.boolean(),
  });
  const parsed = z.object({ version: z.literal(1), hosts: z.array(z.unknown()) }).safeParse(value);
  if (!parsed.success) return { readable: false, hosts: [] };
  return { readable: true, hosts: parsed.data.hosts.flatMap(raw => record.safeParse(raw).data ?? []) };
}

describe('parseSshHostsFile', () => {
  it.each([undefined, null, 'text', { version: 3, hosts: [] }, { hosts: 'none' }])(
    'reads %j as an empty list',
    value => {
      expect(parseSshHostsFile(value)).toEqual({ version: 1, hosts: [] });
    }
  );

  it('loads a file of alias hosts, as builds before typed hosts wrote it, unchanged', () => {
    const file = {
      version: 1,
      hosts: [stored(host({ routes: [aliasRoute('devbox'), aliasRoute('devbox-vpn')] })), stored(host({ id: 'h2' }))],
    };
    const parsed = parseSshHostsFile(file);
    expect(parsed).toEqual({
      version: 1,
      hosts: [host({ routes: [aliasRoute('devbox'), aliasRoute('devbox-vpn')] }), host({ id: 'h2' })],
    });
    expect(encodeSshHostsFile(parsed)).toEqual(file);
  });

  it('round-trips typed hosts and hosts with both kinds of route, in route order', () => {
    const contents = {
      version: 1 as const,
      hosts: [
        host(),
        host({ id: 'h2', routes: [manualRoute] }),
        host({ id: 'h3', routes: [manualRoute, aliasRoute('devbox')] }),
      ],
    };
    const file = encodeSshHostsFile(contents);
    expect(file.manualHosts?.map(record => record.id)).toEqual(['h2']);
    expect(parseSshHostsFile(JSON.parse(JSON.stringify(file)))).toEqual(contents);
  });

  it('is read by an alias-only build as its alias hosts, without the typed ones', () => {
    const file = encodeSshHostsFile({
      version: 1,
      hosts: [
        host(),
        host({ id: 'h2', routes: [manualRoute] }),
        host({ id: 'h3', routes: [manualRoute, aliasRoute('devbox')] }),
      ],
    });
    expect(readAsAliasOnlyBuild(JSON.parse(JSON.stringify(file)))).toEqual({
      readable: true,
      hosts: [stored(host()), stored(host({ id: 'h3', routes: [aliasRoute('devbox')] }))],
    });
  });

  it('falls back to the aliases once an alias-only build has changed them', () => {
    const file = encodeSshHostsFile({ version: 1, hosts: [host({ routes: [manualRoute, aliasRoute('devbox')] })] });
    const edited = { ...file, hosts: [{ ...file.hosts[0], aliases: ['devbox', 'devbox-vpn'] }] };
    expect(parseSshHostsFile(edited).hosts[0].routes).toEqual([aliasRoute('devbox'), aliasRoute('devbox-vpn')]);
  });

  it('keeps valid records and drops each bad one on its own', () => {
    const parsed = parseSshHostsFile({
      version: 1,
      hosts: [
        stored(host()),
        { ...stored(host({ id: 'h2' })), aliases: ['-oProxyCommand=id'] },
        { ...stored(host({ id: 'h7' })), aliases: [] },
        { id: 'h3' },
        { ...stored(host()), aliases: ['duplicate-id'] },
      ],
      manualHosts: [
        {
          ...host({ id: 'h5' }),
          routes: [{ source: 'manual', target: { host: '-oProxyCommand=id', user: null, port: null } }],
        },
        { ...host({ id: 'h6' }), routes: [{ ...manualRoute, password: 'secret' }] },
        host({ id: 'h8', routes: [aliasRoute('devbox')] }),
        host({ id: 'h4', reportedHostId: null, lastSeenAt: null, routes: [manualRoute] }),
      ],
    });
    expect(parsed.hosts.map(record => record.id)).toEqual(['h1', 'h4']);
    expect(parsed.hosts[0]).toEqual(host());
    expect(parsed.hosts[1].routes).toEqual([manualRoute]);
  });
});

describe('sshHostsFile', () => {
  let directory = '';
  let path = '';
  const logs: string[] = [];
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'b4m-hosts-'));
    path = join(directory, 'hosts.json');
    logs.length = 0;
  });
  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it('saves and loads the list owner-only, and starts empty without a file', async () => {
    const store = sshHostsFile(path, message => logs.push(message));
    expect(await store.load()).toEqual({ version: 1, hosts: [] });
    const contents = { version: 1 as const, hosts: [host(), host({ id: 'h2', routes: [manualRoute] })] };
    expect(await store.update(contents)).toEqual(contents);
    expect(await sshHostsFile(path, () => undefined).load()).toEqual(contents);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(readAsAliasOnlyBuild(JSON.parse(await readFile(path, 'utf8'))).hosts).toEqual([stored(host())]);
    expect(logs).toEqual([]);
  });

  it('forgets the last typed host on disk, not just in memory', async () => {
    const store = sshHostsFile(path, () => undefined);
    await store.load();
    await store.update({ version: 1, hosts: [host(), host({ id: 'h2', routes: [manualRoute] })] });
    await store.update({ hosts: [host()] });
    expect(await sshHostsFile(path, () => undefined).load()).toEqual({ version: 1, hosts: [host()] });
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({ version: 1, hosts: [stored(host())] });
  });

  it.each([
    ['a broken edit', '{ "version": 1, "hosts": [ }'],
    ['a newer version', JSON.stringify({ version: 3, hosts: [stored(host())] })],
  ])('keeps a copy of %s before the first save replaces it', async (_what, text) => {
    await writeFile(path, text);
    const store = sshHostsFile(path, message => logs.push(message));

    expect(await store.load()).toEqual({ version: 1, hosts: [] });
    await store.update({ version: 1, hosts: [host({ id: 'h9' })] });

    expect(await readFile(`${path}${UNREADABLE_COPY_SUFFIX}`, 'utf8')).toBe(text);
    expect(logs).toEqual([expect.stringContaining('could not be read')]);
  });
});
