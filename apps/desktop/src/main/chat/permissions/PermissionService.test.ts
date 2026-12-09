import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClaudeCodeSettings } from './ClaudeCodeSettings';
import { PermissionRuleStore } from './PermissionRuleStore';
import { PermissionService } from './PermissionService';
import type { PermissionSubject } from './rules';

const bash = (command: string): PermissionSubject => ({
  tool: 'bash_execute',
  shell: { script: command, commands: [{ text: command, words: command, coverable: true }], directories: [] },
});

async function writeSettings(path: string, permissions: Record<string, unknown>): Promise<void> {
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, JSON.stringify({ permissions }), 'utf8');
}

/**
 * Save until the watcher has picked the change up. macOS can drop an event that lands within
 * milliseconds of a watch starting, which a person editing the file never hits; saving again is
 * what an editor would do.
 */
async function savedUntil(
  path: string,
  permissions: Record<string, unknown>,
  applied: () => Promise<boolean>,
  { recreateFolder = false } = {}
): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    // A dropped mkdir event is only seen again if the folder is made again.
    if (recreateFolder) await rm(join(path, '..'), { recursive: true, force: true });
    await writeSettings(path, permissions);
    const until = Date.now() + 500;
    while (Date.now() < until) {
      if (await applied()) return;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  }
  throw new Error(`${path} was never reloaded`);
}

describe('PermissionService', () => {
  let home: string;
  let project: string;
  let userData: string;
  let managedPath: string;
  let trusted: Set<string>;
  let warn: ReturnType<typeof vi.fn<(message: string) => void>>;
  let claudeCode: ClaudeCodeSettings;
  let service: PermissionService;
  let changes: number;

  const build = () => {
    claudeCode = new ClaudeCodeSettings({
      home,
      managedPath,
      logger: { warn },
      debounceMs: 20,
      onChange: () => {
        changes++;
        service.invalidate();
      },
    });
    service = new PermissionService({
      store: new PermissionRuleStore(join(userData, 'permission-rules.json')),
      claudeCode,
      isTrusted: async directory => trusted.has(directory),
      home,
      protectedRoots: [userData, join(home, '.claude')],
      logger: { warn },
    });
  };

  const decide = async (subject: PermissionSubject, scope = { project, workingDirectory: project }) =>
    (await service.rulesFor(scope)).evaluate(subject);

  beforeEach(async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'b4m-permissions-')));
    home = join(root, 'home');
    project = join(root, 'project');
    userData = join(root, 'userData');
    managedPath = join(root, 'managed', 'managed-settings.json');
    await mkdir(home, { recursive: true });
    await mkdir(project, { recursive: true });
    trusted = new Set();
    warn = vi.fn<(message: string) => void>();
    changes = 0;
    build();
  });

  afterEach(async () => {
    claudeCode.dispose();
    await rm(join(home, '..'), { recursive: true, force: true });
  });

  it('applies Claude Code user rules, deny over ask over allow across every source', async () => {
    await writeSettings(join(home, '.claude', 'settings.json'), {
      allow: ['Bash(git status:*)', 'Bash(rm:*)'],
      ask: ['Bash(git push:*)'],
    });
    await writeSettings(managedPath, { deny: ['Bash(rm:*)'] });
    await service.start();
    await service.setRules({ kind: 'user' }, { allow: ['Bash(git push:*)'], ask: [], deny: ['Bash(git status:*)'] });

    expect(await decide(bash('rm x'))).toMatchObject({ decision: 'deny', rule: { source: { id: 'cc-managed' } } });
    expect(await decide(bash('git push'))).toMatchObject({ decision: 'ask', rule: { source: { id: 'cc-user' } } });
    expect(await decide(bash('git status'))).toMatchObject({
      decision: 'deny',
      rule: { source: { id: 'desktop-user' } },
    });
  });

  it('loads imported user sources for a settings snapshot before start finishes', async () => {
    await writeSettings(join(home, '.claude', 'settings.json'), { deny: ['Bash(rm:*)'] });
    const state = await service.state();
    expect(state.claudeCode.find(source => source.id === 'cc-user')).toMatchObject({
      status: 'loaded',
      rules: [{ rule: 'Bash(rm:*)', list: 'deny' }],
    });
  });

  it('reads the user local file and keeps desktop project rules to their project', async () => {
    await writeSettings(join(home, '.claude', 'settings.local.json'), { allow: ['Bash(gh pr view:*)'] });
    await service.start();
    await service.setRules({ kind: 'project', directory: project }, { allow: ['Bash(make:*)'], ask: [], deny: [] });

    expect((await decide(bash('gh pr view 1'))).decision).toBe('allow');
    expect((await decide(bash('make test'))).decision).toBe('allow');
    expect((await decide(bash('make test'), { project: home, workingDirectory: home })).decision).toBeNull();
  });

  it("ignores an untrusted project's allows but keeps its denies and asks", async () => {
    await writeSettings(join(project, '.claude', 'settings.json'), {
      allow: ['Bash(curl:*)'],
      deny: ['Bash(rm:*)'],
      ask: ['Bash(git push:*)'],
    });
    await writeSettings(join(project, '.claude', 'settings.local.json'), { allow: ['Bash(npm publish:*)'] });
    await service.start();

    expect((await decide(bash('curl https://example.com'))).decision).toBeNull();
    expect((await decide(bash('npm publish'))).decision).toBeNull();
    expect((await decide(bash('rm x'))).decision).toBe('deny');
    expect((await decide(bash('git push'))).decision).toBe('ask');
    expect((await service.state()).claudeCode.find(source => source.id === `cc-project:${project}`)?.note).toMatch(
      /not trusted/
    );

    trusted.add(project);
    service.invalidate();
    expect((await decide(bash('curl https://example.com'))).decision).toBe('allow');
    expect((await decide(bash('npm publish'))).decision).toBe('allow');
  });

  it('stops applying Claude Code rules when sharing is off', async () => {
    await writeSettings(join(home, '.claude', 'settings.json'), { allow: ['Bash(ls:*)'] });
    await service.start();
    expect((await decide(bash('ls'))).decision).toBe('allow');

    await service.setShareClaudeCode(false);
    expect((await decide(bash('ls'))).decision).toBeNull();
    expect((await service.state()).shareClaudeCode).toBe(false);
  });

  it('logs an entry that does not parse or map once, and applies the rest', async () => {
    await writeSettings(join(home, '.claude', 'settings.json'), { allow: ['Task', 'Bash(ls:*)', 'Bash()'] });
    await service.start();
    expect((await decide(bash('ls'))).decision).toBe('allow');
    service.invalidate();
    await decide(bash('ls'));

    expect(warn).toHaveBeenCalledTimes(2);
    const view = (await service.state()).claudeCode.find(source => source.id === 'cc-user');
    expect(view?.rules.filter(rule => rule.problem).map(rule => rule.rule)).toEqual(['Task', 'Bash()']);
  });

  it('compiles once per project until something changes', async () => {
    await service.start();
    const first = service.rulesFor({ project, workingDirectory: project });
    expect(service.rulesFor({ project, workingDirectory: project })).toBe(first);
    service.invalidate();
    expect(service.rulesFor({ project, workingDirectory: project })).not.toBe(first);
  });

  it('reloads a watched Claude Code file after an edit, with no restart', async () => {
    await writeSettings(join(home, '.claude', 'settings.json'), { allow: [] });
    await service.start();
    expect((await decide(bash('git log'))).decision).toBeNull();

    await savedUntil(
      join(home, '.claude', 'settings.json'),
      { allow: ['Bash(git log:*)'] },
      async () => changes > 0 && (await decide(bash('git log'))).decision === 'allow'
    );
    expect((await decide(bash('git log'))).decision).toBe('allow');
  });

  it("starts watching a project's .claude folder once it is created", async () => {
    trusted.add(project);
    await service.start();
    expect((await decide(bash('make'))).decision).toBeNull();

    await savedUntil(
      join(project, '.claude', 'settings.json'),
      { allow: ['Bash(make:*)'] },
      async () => (await decide(bash('make'))).decision === 'allow',
      { recreateFolder: true }
    );
  });

  it('refuses compilation when an imported rule source is unreadable', async () => {
    await mkdir(join(home, '.claude'), { recursive: true });
    await writeFile(join(home, '.claude', 'settings.json'), '{broken');
    await service.start();
    await service.setRules({ kind: 'user' }, { allow: ['Bash(rm:*)'], ask: [], deny: [] });
    await expect(decide(bash('rm x'))).rejects.toThrow('Cannot read permission rules');
  });

  it('refuses a rule that does not parse, and saves nothing', async () => {
    const result = await service.setRules({ kind: 'user' }, { allow: ['Bash(ls:*)', 'Nope(x)'], ask: [], deny: [] });
    expect(result.ok).toBe(false);
    expect((await service.state()).user).toEqual([]);
  });

  it('saves the rules an approval card derived as user-level allows', async () => {
    await service.rememberAllows(['Bash(gh pr create:*)', 'not a rule!']);
    expect((await decide(bash('gh pr create --fill'))).decision).toBe('allow');
    expect((await service.state()).user).toEqual([{ rule: 'Bash(gh pr create:*)', list: 'allow' }]);
  });

  it('revokes one user allow, keeping the other lists and the compiled rules current', async () => {
    await service.setRules({ kind: 'user' }, { allow: ['Bash(ls:*)', 'Bash(pwd)'], ask: ['Bash(ls:*)'], deny: [] });
    expect((await decide(bash('pwd'))).decision).toBe('allow');
    expect(await service.revokeAllow({ kind: 'user' }, 'Bash(pwd)')).toBe(true);
    expect((await decide(bash('pwd'))).decision).toBeNull();
    expect((await service.state()).user).toEqual([
      { rule: 'Bash(ls:*)', list: 'allow' },
      { rule: 'Bash(ls:*)', list: 'ask' },
    ]);
  });

  it("revokes a project allow only from that project's rules", async () => {
    await service.setRules({ kind: 'user' }, { allow: ['Bash(pwd)'], ask: [], deny: [] });
    await service.setRules({ kind: 'project', directory: project }, { allow: ['Bash(pwd)'], ask: [], deny: [] });
    expect(await service.revokeAllow({ kind: 'project', directory: project }, 'Bash(pwd)')).toBe(true);
    const stored = await new PermissionRuleStore(join(userData, 'permission-rules.json')).read();
    expect(stored.user.allow).toEqual(['Bash(pwd)']);
    expect(stored.projects[project]?.allow ?? []).toEqual([]);
  });

  it("applies a main checkout's project-root path rules to a worktree's own files", async () => {
    const worktree = join(project, '..', 'worktree');
    const linked = new PermissionService({
      store: new PermissionRuleStore(join(userData, 'permission-rules.json')),
      claudeCode,
      isTrusted: async () => false,
      home,
      protectedRoots: [],
      mainCheckoutOf: async directory => (directory === worktree ? project : null),
      logger: { warn },
    });
    await linked.setRules({ kind: 'project', directory: project }, { allow: ['Edit(/notes.md)'], ask: [], deny: [] });
    const rules = await linked.rulesFor({ project: worktree, workingDirectory: worktree });
    expect(rules.evaluate({ tool: 'file_write', paths: [join(worktree, 'notes.md')] }).decision).toBe('allow');
    expect(rules.evaluate({ tool: 'file_write', paths: [join(project, 'notes.md')] }).decision).toBeNull();
  });

  it('leaves a project with no stored rules unchanged when revoking from it', async () => {
    expect(await service.revokeAllow({ kind: 'project', directory: project }, 'Bash(pwd)')).toBe(false);
    const stored = await new PermissionRuleStore(join(userData, 'permission-rules.json')).read();
    expect(stored.projects[project]?.allow ?? []).toEqual([]);
  });

  it("keeps a worktree's signing grant under its main checkout, lists it, and revokes it", async () => {
    const worktree = join(project, '..', 'worktree');
    const linked = new PermissionService({
      store: new PermissionRuleStore(join(userData, 'permission-rules.json')),
      claudeCode,
      isTrusted: async () => false,
      home,
      protectedRoots: [],
      mainCheckoutOf: async directory => (directory === worktree ? project : null),
      logger: { warn },
    });
    expect(await linked.signingAllowed(project)).toBe(false);
    await linked.rememberProjectSigning(worktree);
    await linked.rememberProjectSigning(project);
    expect(await linked.signingAllowed(project)).toBe(true);
    expect(await linked.signingAllowed(worktree)).toBe(true);
    expect(await linked.signingAllowed(join(project, '..', 'other'))).toBe(false);
    expect((await linked.state()).signingProjects).toEqual([project]);
    expect((await linked.revokeProjectSigning(project)).signingProjects).toEqual([]);
    expect(await linked.signingAllowed(worktree)).toBe(false);
  });

  it('reads a file without signing grants, and resolves and de-duplicates stored ones, dropping a relative one', async () => {
    const path = join(userData, 'permission-rules.json');
    await mkdir(userData, { recursive: true });
    await writeFile(path, JSON.stringify({ user: { allow: ['Bash(pwd)'] } }), 'utf8');
    expect((await new PermissionRuleStore(path).read()).signingProjects).toEqual([]);
    await writeFile(path, JSON.stringify({ signingProjects: [project, `${project}/.`, '', 'relative/dir'] }), 'utf8');
    expect((await new PermissionRuleStore(path).read()).signingProjects).toEqual([project]);
  });
});

describe('PermissionService in a git worktree', () => {
  let root: string;
  let home: string;
  let main: string;
  let worktree: string;
  let userData: string;
  let trusted: Set<string>;
  let warn: ReturnType<typeof vi.fn<(message: string) => void>>;
  let claudeCode: ClaudeCodeSettings;
  let service: PermissionService;
  let changes: number;
  const worktrees = new Map<string, string>();

  const decide = async (subject: PermissionSubject, directory = worktree) =>
    (await service.rulesFor({ project: directory, workingDirectory: directory })).evaluate(subject);
  const mainLocal = () => join(main, '.claude', 'settings.local.json');
  const mainShared = () => join(main, '.claude', 'settings.json');

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'b4m-permissions-worktree-')));
    home = join(root, 'home');
    main = join(root, 'repo');
    worktree = join(root, 'repo', '.b4m', 'worktrees', 'feature');
    userData = join(root, 'userData');
    await mkdir(home, { recursive: true });
    await mkdir(worktree, { recursive: true });
    worktrees.clear();
    worktrees.set(worktree, main);
    trusted = new Set([worktree]);
    warn = vi.fn<(message: string) => void>();
    changes = 0;
    const mainCheckoutOf = vi.fn(async (directory: string) => worktrees.get(directory) ?? null);
    claudeCode = new ClaudeCodeSettings({
      home,
      managedPath: join(root, 'managed', 'managed-settings.json'),
      logger: { warn },
      debounceMs: 20,
      mainCheckoutOf,
      onChange: () => {
        changes++;
        service.invalidate();
      },
    });
    service = new PermissionService({
      store: new PermissionRuleStore(join(userData, 'permission-rules.json')),
      claudeCode,
      isTrusted: async directory => trusted.has(directory),
      home,
      protectedRoots: [userData, join(home, '.claude')],
      logger: { warn },
    });
  });

  afterEach(async () => {
    claudeCode.dispose();
    await rm(root, { recursive: true, force: true });
  });

  it("applies the main checkout's local allow, ask and deny rules under their own source label", async () => {
    await writeSettings(mainLocal(), {
      allow: ['Bash(make:*)'],
      ask: ['Bash(git push:*)'],
      deny: ['Bash(rm:*)'],
    });
    await service.start();

    const source = {
      id: `cc-project-local-main:${worktree}`,
      label: 'Claude Code project (local, main checkout)',
      path: mainLocal(),
    };
    expect(await decide(bash('make test'))).toMatchObject({ decision: 'allow', rule: { source } });
    expect(await decide(bash('git push'))).toMatchObject({ decision: 'ask', rule: { source } });
    expect(await decide(bash('rm x'))).toMatchObject({ decision: 'deny', rule: { source } });
    expect((await service.state()).claudeCode.find(view => view.id === source.id)).toMatchObject({
      label: `Claude Code project (local, main checkout): ${worktree}`,
      path: mainLocal(),
      status: 'loaded',
    });
  });

  it("ignores the main checkout's allows until the project is trusted, keeping its asks and denies", async () => {
    trusted.clear();
    await writeSettings(mainLocal(), { allow: ['Bash(make:*)'], ask: ['Bash(git push:*)'], deny: ['Bash(rm:*)'] });
    await service.start();

    expect((await decide(bash('make test'))).decision).toBeNull();
    expect((await decide(bash('git push'))).decision).toBe('ask');
    expect((await decide(bash('rm x'))).decision).toBe('deny');
    expect(
      (await service.state()).claudeCode.find(view => view.id === `cc-project-local-main:${worktree}`)?.note
    ).toMatch(/not trusted/);

    trusted.add(worktree);
    service.invalidate();
    expect((await decide(bash('make test'))).decision).toBe('allow');
  });

  it("resolves the main checkout's path rules against the worktree", async () => {
    await writeSettings(mainLocal(), { allow: ['Edit(/notes.md)'] });
    await service.start();
    const rules = await service.rulesFor({ project: worktree, workingDirectory: worktree });
    expect(rules.evaluate({ tool: 'file_write', paths: [join(worktree, 'notes.md')] }).decision).toBe('allow');
    expect(rules.evaluate({ tool: 'file_write', paths: [join(main, 'notes.md')] }).decision).toBeNull();
  });

  it("keeps the worktree's own file over the main checkout's, file by file", async () => {
    await writeSettings(mainLocal(), { allow: ['Bash(make:*)'] });
    await writeSettings(join(worktree, '.claude', 'settings.local.json'), { allow: ['Bash(npm test)'] });
    await writeSettings(mainShared(), { deny: ['Bash(curl:*)'] });
    await service.start();

    expect((await decide(bash('make test'))).decision).toBeNull();
    expect(await decide(bash('npm test'))).toMatchObject({
      decision: 'allow',
      rule: { source: { id: `cc-project-local:${worktree}` } },
    });
    // The worktree has no settings.json of its own, so the main checkout's applies.
    expect(await decide(bash('curl x'))).toMatchObject({
      decision: 'deny',
      rule: { source: { id: `cc-project-main:${worktree}`, label: 'Claude Code project (main checkout)' } },
    });
    const ids = (await service.state()).claudeCode.map(view => view.id);
    expect(ids).toContain(`cc-project-local:${worktree}`);
    expect(ids).not.toContain(`cc-project-local-main:${worktree}`);
    expect(ids).toContain(`cc-project-main:${worktree}`);
    expect(ids).not.toContain(`cc-project:${worktree}`);
  });

  it("drops the main checkout's shared file once the worktree has its own", async () => {
    await writeSettings(mainShared(), { deny: ['Bash(curl:*)'] });
    await writeSettings(join(worktree, '.claude', 'settings.json'), { ask: ['Bash(curl:*)'] });
    await service.start();
    expect(await decide(bash('curl x'))).toMatchObject({
      decision: 'ask',
      rule: { source: { id: `cc-project:${worktree}` } },
    });
  });

  it('reads nothing from elsewhere for a folder that is not a worktree', async () => {
    await writeSettings(mainLocal(), { allow: ['Bash(make:*)'], deny: ['Bash(rm:*)'] });
    const other = join(root, 'other');
    await mkdir(other);
    trusted.add(other);
    await service.start();

    expect((await decide(bash('rm x'), other)).decision).toBeNull();
    expect((await service.state()).claudeCode.map(view => view.id)).toEqual([
      'cc-managed',
      'cc-user-local',
      'cc-user',
      `cc-project-local:${other}`,
      `cc-project:${other}`,
    ]);
  });

  it('gives each worktree of one repository the main checkout rules, under the main checkout too', async () => {
    const second = join(root, 'repo', '.b4m', 'worktrees', 'second');
    await mkdir(second, { recursive: true });
    worktrees.set(second, main);
    trusted.add(second).add(main);
    await writeSettings(mainLocal(), { allow: ['Bash(make:*)'] });
    await service.start();

    expect((await decide(bash('make'))).decision).toBe('allow');
    expect((await decide(bash('make'), second)).decision).toBe('allow');
    expect(await decide(bash('make'), main)).toMatchObject({
      decision: 'allow',
      rule: { source: { id: `cc-project-local:${main}` } },
    });
    expect((await decide(bash('make'))).decision).toBe('allow');
  });

  it('carries on without the main checkout when it is gone or its file cannot be read', async () => {
    await rm(main, { recursive: true, force: true });
    await mkdir(worktree, { recursive: true });
    await writeSettings(join(worktree, '.claude', 'settings.json'), { allow: ['Bash(make:*)'] });
    worktrees.set(worktree, join(root, 'gone'));
    await service.start();
    expect((await decide(bash('make'))).decision).toBe('allow');

    const unreadable = join(root, 'unreadable');
    const unreadableWorktree = join(root, 'wt-unreadable');
    await mkdir(unreadableWorktree);
    worktrees.set(unreadableWorktree, unreadable);
    trusted.add(unreadableWorktree);
    await mkdir(join(unreadable, '.claude'), { recursive: true });
    await writeFile(join(unreadable, '.claude', 'settings.local.json'), '{broken');
    expect((await decide(bash('make'), unreadableWorktree)).decision).toBeNull();
    expect(
      (await service.state()).claudeCode.find(view => view.id === `cc-project-local-main:${unreadableWorktree}`)
    ).toMatchObject({ status: 'unreadable', note: expect.stringMatching(/skipped/) });
  });

  it('still refuses a worktree whose own file cannot be read, whatever the main checkout holds', async () => {
    await writeSettings(mainLocal(), { allow: ['Bash(make:*)'] });
    await mkdir(join(worktree, '.claude'), { recursive: true });
    await writeFile(join(worktree, '.claude', 'settings.local.json'), '{broken');
    await service.start();
    await expect(decide(bash('make'))).rejects.toThrow('Cannot read permission rules');
  });

  it("reloads the main checkout's file after an edit, with no restart", async () => {
    await service.start();
    expect((await decide(bash('make'))).decision).toBeNull();
    await savedUntil(
      mainLocal(),
      { allow: ['Bash(make:*)'] },
      async () => changes > 0 && (await decide(bash('make'))).decision === 'allow',
      { recreateFolder: true }
    );
  });
});

describe('PermissionRuleStore', () => {
  it('round-trips through the file, written owner-only', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'b4m-rule-store-'));
    const path = join(dir, 'permission-rules.json');
    const store = new PermissionRuleStore(path);
    await store.setLists({ kind: 'user' }, { allow: ['Bash(ls:*)', 'Bash(ls:*)'], ask: ['WebSearch'], deny: [] });
    await store.setLists({ kind: 'project', directory: '/work/x' }, { allow: [], ask: [], deny: ['Bash(rm:*)'] });
    await store.setShareClaudeCode(false);

    const reread = await new PermissionRuleStore(path).read();
    expect(reread).toEqual({
      shareClaudeCode: false,
      user: { allow: ['Bash(ls:*)'], ask: ['WebSearch'], deny: [] },
      projects: { '/work/x': { allow: [], ask: [], deny: ['Bash(rm:*)'] } },
      signingProjects: [],
    });
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(path, 'utf8')).shareClaudeCode).toBe(false);
    await rm(dir, { recursive: true, force: true });
  });

  it('serializes concurrent changes without losing rules or sharing preferences', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'b4m-rule-store-'));
    try {
      const path = join(dir, 'permission-rules.json');
      const store = new PermissionRuleStore(path);
      await Promise.all([
        store.addUserAllows(['Bash(ls:*)']),
        store.addUserAllows(['Bash(git status:*)']),
        store.setShareClaudeCode(false),
        store.setLists({ kind: 'project', directory: '/work/x' }, { allow: [], ask: [], deny: ['Bash(rm:*)'] }),
      ]);
      expect(await new PermissionRuleStore(path).read()).toMatchObject({
        shareClaudeCode: false,
        user: { allow: ['Bash(ls:*)', 'Bash(git status:*)'] },
        projects: { '/work/x': { deny: ['Bash(rm:*)'] } },
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('keeps the last committed permissions after a failed save and can retry', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'b4m-rule-store-'));
    try {
      const path = join(dir, 'permission-rules.json');
      const store = new PermissionRuleStore(path);
      await store.setShareClaudeCode(false);
      await mkdir(`${path}.tmp`);
      await expect(store.addUserAllows(['Bash(rm:*)'])).rejects.toThrow();
      expect(await store.read()).toMatchObject({ shareClaudeCode: false, user: { allow: [] } });
      await rm(`${path}.tmp`, { recursive: true });
      await store.addUserAllows(['Bash(ls:*)']);
      expect(await new PermissionRuleStore(path).read()).toMatchObject({ user: { allow: ['Bash(ls:*)'] } });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('defaults only for a missing file and rejects corrupt rules', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'b4m-rule-store-'));
    await writeFile(join(dir, 'bad.json'), '{not json', 'utf8');
    for (const name of ['missing.json']) {
      expect(await new PermissionRuleStore(join(dir, name)).read()).toEqual({
        shareClaudeCode: true,
        user: { allow: [], ask: [], deny: [] },
        projects: {},
        signingProjects: [],
      });
    }
    await expect(new PermissionRuleStore(join(dir, 'bad.json')).read()).rejects.toThrow();
    await writeFile(join(dir, 'bad.json'), JSON.stringify({ user: { deny: 'Bash(rm:*)' } }));
    await expect(new PermissionRuleStore(join(dir, 'bad.json')).read()).rejects.toThrow();
    await rm(dir, { recursive: true, force: true });
  });
});
