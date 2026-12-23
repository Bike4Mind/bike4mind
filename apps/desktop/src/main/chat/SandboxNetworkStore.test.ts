import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SandboxNetworkStore } from './SandboxNetworkStore';
import { buildProfile, buildProtectedOnlyProfile } from './tools/sandbox';

describe('SandboxNetworkStore', () => {
  let directory: string;
  let file: string;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'b4m-sandbox-network-'));
    file = join(directory, 'sandbox-network.json');
  });
  afterEach(() => rm(directory, { recursive: true, force: true }));

  const make = (prerelease = false, remotes: string[] = []) =>
    new SandboxNetworkStore(file, prerelease, async () => remotes);
  const hostsOf = async (store: SandboxNetworkStore, project?: string) =>
    (await store.effectiveAllowlist(project)).map(entry => entry.host);

  it('starts with only the defaults when there is no file', async () => {
    const settings = await make().settings();
    expect(settings).toMatchObject({ user: [], projects: [], enabled: false, explicit: false });
    expect(settings.defaults).toContain('github.com');
  });

  it('writes the file atomically with mode 0600 and reads it back from a new instance', async () => {
    await make().add('user', 'Example.com');
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await make().settings()).user).toEqual(['example.com']);
  });

  it('keys project additions by path and applies them to that project only', async () => {
    const store = make();
    await store.add('project', 'a.example.com', '/work/a');
    await store.add('project', 'b.example.com', '/work/b');
    expect(await hostsOf(store, '/work/a')).toContain('a.example.com');
    expect(await hostsOf(store, '/work/a')).not.toContain('b.example.com');
    expect(await hostsOf(store, '/work/c')).not.toContain('a.example.com');
    expect(await hostsOf(store)).not.toContain('a.example.com');
  });

  it('applies the user list to every project, with the project remotes on top of the defaults', async () => {
    const store = make(false, ['git.corp.example']);
    await store.add('user', 'cdn.example.com');
    await store.fixRemoteHosts('/work/a');
    const hosts = await hostsOf(store, '/work/a');
    expect(hosts).toEqual(expect.arrayContaining(['github.com', 'git.corp.example', 'cdn.example.com']));
    expect(await hostsOf(store)).not.toContain('git.corp.example');
  });

  it('removes a host and drops an emptied project entry', async () => {
    const store = make();
    await store.add('project', 'a.example.com', '/work/a');
    expect((await store.remove('project', 'a.example.com', '/work/a')).projects).toEqual([]);
    await store.add('user', 'x.example.com');
    expect((await store.remove('user', 'x.example.com')).user).toEqual([]);
  });

  it('refuses an invalid host and a project list with no project', async () => {
    const store = make();
    await expect(store.add('user', 'https://example.com')).rejects.toThrow();
    await expect(store.add('project', 'example.com')).rejects.toThrow('project');
    expect((await store.settings()).user).toEqual([]);
  });

  it.each([
    ['unparseable text', 'not json'],
    ['an empty file', ''],
    ['null', 'null'],
    ['the wrong shapes', JSON.stringify({ user: 'github.com', projects: [1, 2] })],
  ])('treats %s as empty, so a damaged file adds no host', async (_name, contents) => {
    await writeFile(file, contents);
    expect(await make().settings()).toMatchObject({ user: [], projects: [] });
  });

  it('drops stored entries that are not valid hosts', async () => {
    await writeFile(
      file,
      JSON.stringify({
        user: ['ok.example.com', 'https://evil.example', 42],
        projects: { '/p': ['*.fine.example', ''] },
      })
    );
    const settings = await make().settings();
    expect(settings.user).toEqual(['ok.example.com']);
    expect(settings.projects).toEqual([{ project: '/p', hosts: ['*.fine.example'] }]);
  });

  it('normalizes project keys read from the file and drops relative ones', async () => {
    await writeFile(
      file,
      JSON.stringify({
        projects: { '/work/a/': ['a.example.com'], '/work/a': ['b.example.com'], 'relative/p': ['c.example.com'] },
      })
    );
    const store = make();
    expect((await store.settings()).projects).toEqual([
      { project: '/work/a', hosts: ['a.example.com', 'b.example.com'] },
    ]);
    expect((await store.remove('project', 'a.example.com', '/work/a')).projects[0]?.hosts).toEqual(['b.example.com']);
  });

  it('removes a host given in a different spelling', async () => {
    const store = make();
    await store.add('user', 'b\u00fccher.example');
    expect((await store.remove('user', 'B\u00dcCHER.example')).user).toEqual([]);
  });

  it('replaces a damaged file on the next write', async () => {
    await writeFile(file, 'not json');
    await make().add('user', 'example.com');
    expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject({ user: ['example.com'] });
  });

  it('keeps every change when several are in flight', async () => {
    const store = make();
    await Promise.all(['a', 'b', 'c', 'd'].map(name => store.add('user', `${name}.example.com`)));
    expect((await make().settings()).user.sort()).toEqual([
      'a.example.com',
      'b.example.com',
      'c.example.com',
      'd.example.com',
    ]);
  });

  it('has both sandbox profiles deny writes to its file', () => {
    make();
    const rule = `(deny file-write* (prefix "${file}"))`;
    expect(buildProfile([], [])).toContain(rule);
    expect(buildProtectedOnlyProfile([])).toContain(rule);
  });

  it('keys a project by its normalized path', async () => {
    const store = make();
    await store.add('project', 'a.example.com', '/work/a/');
    expect(await hostsOf(store, '/work/a')).toContain('a.example.com');
    expect((await store.settings()).projects).toEqual([{ project: '/work/a', hosts: ['a.example.com'] }]);
  });

  it('keeps an add that overlaps the first read', async () => {
    const store = make();
    await Promise.all([store.add('user', 'a.example.com'), store.settings()]);
    await store.add('user', 'b.example.com');
    expect((await make().settings()).user).toEqual(['a.example.com', 'b.example.com']);
  });

  describe('the recorded remote hosts', () => {
    let remotes: string[];
    const recording = (path = file) =>
      new SandboxNetworkStore(
        path,
        false,
        async () => remotes,
        async () => null
      );
    beforeEach(() => {
      remotes = ['git.corp.example'];
    });

    it('keep a project with no remotes at none, across launches and list changes', async () => {
      remotes = [];
      await recording().fixRemoteHosts('/work/a');
      remotes = ['later.example.com'];
      const store = recording();
      await store.add('user', 'cdn.example.com');
      await store.fixRemoteHosts('/work/a/');
      expect(await hostsOf(store, '/work/a')).not.toContain('later.example.com');
      expect(await hostsOf(store, '/work/a')).toContain('cdn.example.com');
    });

    it('are kept per project, and are not listed as project additions', async () => {
      const store = recording();
      await store.fixRemoteHosts('/work/a');
      remotes = ['b.example.com'];
      await store.fixRemoteHosts('/work/b');
      expect(await hostsOf(store, '/work/a')).not.toContain('b.example.com');
      expect(await hostsOf(store, '/work/b')).toContain('b.example.com');
      expect((await store.settings()).projects).toEqual([]);
    });

    it('are those recorded first when two chats start at once', async () => {
      const reads = [Promise.withResolvers<string[]>(), Promise.withResolvers<string[]>()];
      let read = 0;
      const store = new SandboxNetworkStore(
        file,
        false,
        () => reads[read++].promise,
        async () => null
      );
      const first = store.fixRemoteHosts('/work/a');
      const second = store.fixRemoteHosts('/work/a');
      reads[0].resolve(['git.corp.example']);
      await first;
      reads[1].resolve(['later.example.com']);
      await second;
      expect(await hostsOf(store, '/work/a')).toContain('git.corp.example');
      expect(await hostsOf(store, '/work/a')).not.toContain('later.example.com');
    });

    it('hold for the launch when they cannot be saved', async () => {
      await writeFile(join(directory, 'blocker'), '');
      const store = recording(join(directory, 'blocker', 'sandbox-network.json'));
      await expect(store.fixRemoteHosts('/work/a')).rejects.toThrow();
      remotes = ['later.example.com'];
      await store.fixRemoteHosts('/work/a');
      expect(await hostsOf(store, '/work/a')).toContain('git.corp.example');
      expect(await hostsOf(store, '/work/a')).not.toContain('later.example.com');
    });
  });

  describe('the sandboxNetwork preference', () => {
    it('defaults to off on stable and on in a prerelease build', async () => {
      expect(await make(false).enabled()).toBe(false);
      expect(await make(true).enabled()).toBe(true);
    });

    it('lets an explicit choice win, and null returns to the build default', async () => {
      const store = make(true);
      await store.setEnabled(false);
      expect(await make(true).settings()).toMatchObject({ enabled: false, explicit: true });
      await store.setEnabled(null);
      expect(await make(true).settings()).toMatchObject({ enabled: true, explicit: false });
    });

    it('keeps the lists when the preference changes', async () => {
      const store = make();
      await store.add('user', 'example.com');
      await store.setEnabled(true);
      expect((await make().settings()).user).toEqual(['example.com']);
    });
  });
});
