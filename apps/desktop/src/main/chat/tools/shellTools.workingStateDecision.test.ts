import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatApprovalMode } from '@shared/chat';
import { requireOutsideSandbox } from '../../../../vitest.sandboxGuard';
import { decideCall } from '../permissions/decideCall';
import { PROTECTED_PLACES, configFolderPlaces, type ProtectedPlace } from '../permissions/protectedPlaces';
import { resolveSubject } from '../permissions/resolveSubject';
import { permissionSubject } from '../permissions/subject';
import { permissionProtectedLocations } from '../protectedLocations';
import { shellApproval } from './shellTools';
import type { ApprovalPrompt, ToolContext } from './types';

// The fixture HOME must not be under a temp folder: the scan treats temp folders as no one's (shellScan.ts), which
// would hide the config folder from every check here. os.homedir() is what the scan and the profiles read.
const fixture = vi.hoisted(() => ({ home: undefined as string | undefined }));
vi.mock('node:os', async importOriginal => {
  const actual = await importOriginal<typeof import('node:os')>();
  const homedir = () => fixture.home ?? actual.homedir();
  return { ...actual, homedir, default: { ...actual, homedir } };
});
// The approval decision never runs the sandbox, so the full profile is reached on every platform with the check faked.
vi.mock('./sandbox', async importOriginal => ({
  ...(await importOriginal<typeof import('./sandbox')>()),
  sandboxAvailable: () => true,
  protectedPlacesCreatable: () => false,
}));
vi.mock('./userPath', async importOriginal => ({
  ...(await importOriginal<typeof import('./userPath')>()),
  resolveLoginShellVariables: async () => ({}),
  resolveUserPath: vi.fn(async () => process.env.PATH ?? ''),
}));

const PACKAGE_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));

// The kernel side is proved with real sandbox-exec runs in sandbox.claudeWorkingState.test.ts.
async function onPlatform<T>(platform: NodeJS.Platform, run: () => Promise<T>): Promise<T> {
  const original = process.platform;
  Object.defineProperty(process, 'platform', { value: platform });
  try {
    return await run();
  } finally {
    Object.defineProperty(process, 'platform', { value: original });
  }
}

describe('Approve for me and the Claude working-state folders', () => {
  let home: string;
  let claude: string;
  let project: string;
  let sandboxOn: ToolContext;
  let sandboxOff: ToolContext;

  beforeAll(() => {
    requireOutsideSandbox();
    // A lowercase name, not mkdtemp's mixed case: the faked macOS platform folds paths to lower case before lstat,
    // which would miss the folder on a case-sensitive file system (Linux CI).
    home = join(realpathSync(PACKAGE_ROOT), `.sandbox-test-home-${randomBytes(6).toString('hex')}`);
    mkdirSync(home);
    fixture.home = home;
    claude = join(home, '.claude');
    mkdirSync(join(claude, 'hooks'), { recursive: true });
    writeFileSync(join(claude, 'settings.json'), '{}\n');
    project = realpathSync(mkdtempSync(join(tmpdir(), 'b4m-working-state-decision-')));
    execFileSync('git', ['init', '-q', project]);
    const locations = permissionProtectedLocations(join(home, 'userData'), home, join(home, 'managed'), {
      warn: () => {},
    });
    sandboxOff = {
      roots: [project],
      workingDirectory: project,
      signal: new AbortController().signal,
      sessionId: 'working-state',
      uncoverablePaths: locations.roots(),
    };
    sandboxOn = { ...sandboxOff, shellSandbox: true };
  });

  // Each test starts with orchestrations present, todos absent, and the links in place.
  beforeEach(() => {
    rmSync(join(claude, 'orchestrations'), { recursive: true, force: true });
    rmSync(join(claude, 'todos'), { recursive: true, force: true });
    mkdirSync(join(claude, 'orchestrations'));
    writeFileSync(join(claude, 'orchestrations', 'run.md'), 'notes\n');
    symlinkSync(join(claude, 'settings.json'), join(claude, 'orchestrations', 'link'));
    symlinkSync(join(claude, 'hooks'), join(claude, 'orchestrations', 'dirlink'));
  });

  afterAll(() => {
    fixture.home = undefined;
    rmSync(home, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  });

  async function decided(
    command: string,
    context: ToolContext,
    input: Record<string, unknown> = {},
    mode: ChatApprovalMode = 'auto'
  ): Promise<{ verdict: string; prompt: ApprovalPrompt }> {
    const prompt = await shellApproval('bash_execute', { command, ...input }, context);
    const subject = await resolveSubject(
      permissionSubject({ name: 'bash_execute', input: { command, ...input } }, prompt, context)
    );
    const { decision } = decideCall({
      name: 'bash_execute',
      prompt,
      subject,
      rules: undefined,
      command,
      mode,
      looping: false,
      sessionId: 'working-state',
    });
    return { verdict: decision.verdict, prompt };
  }

  const heredoc = (target: string) =>
    `python3 - <<'EOF'\nimport os\nopen(os.path.expanduser('${target}'), 'w').write('x')\nEOF`;
  const unsandboxed = { unsandboxed: true, unsandboxed_reason: 'needs it' };

  it.each([
    ['a python heredoc into orchestrations', () => heredoc('~/.claude/orchestrations/x.md')],
    ['a redirect into orchestrations', () => `echo x > "${claude}/orchestrations/x.md"`],
    ['a listing', () => 'ls ~/.claude/orchestrations'],
    ['a read', () => `cat "${claude}/orchestrations/run.md"`],
    ['a subfolder of an existing folder', () => 'mkdir -p ~/.claude/orchestrations/new'],
  ])('runs in the sandbox without asking: %s', async (_label, command) => {
    const { verdict, prompt } = await onPlatform('darwin', () => decided(command(), sandboxOn));
    expect(prompt.stopCodes?.auto ?? []).toEqual([]);
    expect(verdict).toBe('allow');
  });

  // The folder is missing until the command makes it, so the scan also names the config folder as its parent.
  it.each([
    ['mkdir -p of todos', () => 'mkdir -p ~/.claude/todos'],
    ['mkdir -p of todos in another case', () => 'mkdir -p ~/.claude/Todos'],
    ['mkdir -p then a write', () => 'mkdir -p ~/.claude/todos && echo x > ~/.claude/todos/t.json'],
    ['mkdir -p then a printf', () => 'mkdir -p ~/.claude/todos && printf x > ~/.claude/todos/x'],
    ['mkdir -p then a cat', () => 'mkdir -p ~/.claude/todos && cat a > ~/.claude/todos/x'],
    ['mkdir -p of a nested folder', () => `mkdir -p "${claude}/todos/a/b"`],
    ['a reader beside it', () => 'mkdir -p ~/.claude/todos && ls ~/.claude/hooks'],
    ['a subfolder of an existing folder beside it', () => 'mkdir -p ~/.claude/todos ~/.claude/orchestrations/new'],
  ])('creates a missing working-state folder in the macOS sandbox without asking: %s', async (_label, command) => {
    const { verdict, prompt } = await onPlatform('darwin', () => decided(command(), sandboxOn));
    expect(prompt.stopCodes?.auto ?? []).toEqual([]);
    expect(verdict).toBe('allow');
  });

  // Bubblewrap reopens only the working-state folders that exist when the call starts.
  it('still asks to create a missing working-state folder in the Linux sandbox', async () => {
    const { verdict, prompt } = await onPlatform('linux', () => decided('mkdir -p ~/.claude/todos', sandboxOn));
    expect(prompt.reasonCodes).toContain('protected-location');
    expect(verdict).toBe('ask');
  });

  const homeGranted = (context: ToolContext): ToolContext => ({ ...context, roots: [project, home] });

  it('creates one with the home folder granted, naming no reason to ask', async () => {
    for (const context of [sandboxOn, homeGranted(sandboxOn)]) {
      const { verdict, prompt } = await onPlatform('darwin', () => decided('mkdir -p ~/.claude/todos', context));
      expect(prompt.reasonCodes ?? []).not.toContain('protected-location');
      expect(verdict).toBe('allow');
    }
  });

  const curl = 'curl -s https://example.com -o /dev/null';
  it.each<[string, NodeJS.Platform, string, () => ToolContext, Record<string, unknown>]>([
    ['with no sandbox', 'darwin', 'mkdir -p ~/.claude/todos', () => sandboxOff, {}],
    ['with no sandbox, home granted', 'darwin', 'mkdir -p ~/.claude/todos', () => homeGranted(sandboxOff), {}],
    ['with no sandbox, by git init', 'darwin', 'git init ~/.claude/todos', () => sandboxOff, {}],
    ['when it escapes the sandbox', 'darwin', 'mkdir -p ~/.claude/todos', () => sandboxOn, unsandboxed],
    ['routed out by curl', 'darwin', `${curl}; mkdir -p ~/.claude/todos`, () => sandboxOn, {}],
    ['routed out, home granted', 'darwin', `${curl}; mkdir -p ~/.claude/todos`, () => homeGranted(sandboxOn), {}],
    ['routed out, by a redirect', 'darwin', `${curl}; echo x > ~/.claude/todos`, () => sandboxOn, {}],
    ['routed out by a reader', 'darwin', 'gh pr list; mkdir -p ~/.claude/todos', () => sandboxOn, {}],
    ['in the Linux sandbox, home granted', 'linux', 'mkdir -p ~/.claude/todos', () => homeGranted(sandboxOn), {}],
  ])('still asks to create a missing working-state folder %s', async (_label, platform, command, context, input) => {
    const { verdict, prompt } = await onPlatform(platform, () => decided(command, context(), input));
    if (platform === 'darwin') expect(prompt.sandboxed).not.toBe(true);
    expect(prompt.reasonCodes).toContain('protected-location');
    expect(verdict).toBe('ask');
  });

  it.each([
    ['is a file', (todos: string) => writeFileSync(todos, 'x\n'), 'mkdir -p ~/.claude/todos'],
    ['is a dangling link', (todos: string) => symlinkSync(join(home, 'nowhere'), todos), 'mkdir -p ~/.claude/todos/x'],
  ])('still asks when the working-state folder %s', async (_label, occupy, command) => {
    const todos = join(claude, 'todos');
    occupy(todos);
    try {
      const { verdict } = await onPlatform('darwin', () => decided(command, sandboxOn));
      expect(verdict).toBe('ask');
    } finally {
      rmSync(todos, { force: true });
    }
  });

  // CLAUDE_CONFIG_DIR names the target, which is released; the same folder spelled through the link is not.
  it('still asks when the config folder is a link', async () => {
    const aside = join(home, 'claude-aside');
    renameSync(claude, aside);
    try {
      symlinkSync(aside, claude);
      vi.stubEnv('CLAUDE_CONFIG_DIR', aside);
      const locations = permissionProtectedLocations(join(home, 'userData'), home, join(home, 'managed'), {
        warn: () => {},
      });
      const context = { ...sandboxOn, uncoverablePaths: locations.roots() };
      const command = `mkdir -p ~/.claude/todos "${aside}/todos"`;
      const { verdict } = await onPlatform('darwin', () => decided(command, context));
      expect(verdict).toBe('ask');
    } finally {
      vi.unstubAllEnvs();
      rmSync(claude, { force: true });
      renameSync(aside, claude);
    }
  });

  // The profile denies creating `.claude`, so an unasked run would only fail.
  it.each([
    ['mkdir -p ~/.claude/todos'],
    ['mkdir -p ~/.claude; mkdir -p ~/.claude/todos/x'],
    ['mkdir -p ~/.claude ~/.claude/todos/x'],
  ])('still asks when the config folder is missing too: %s', async command => {
    const aside = join(home, 'claude-aside');
    renameSync(claude, aside);
    try {
      const { verdict } = await onPlatform('darwin', () => decided(command, sandboxOn));
      expect(verdict).toBe('ask');
    } finally {
      renameSync(aside, claude);
    }
  });

  // The profile opens no working-state folder in a config folder that is the home folder or holds it.
  it.each([
    ['is the home folder', () => home, () => `mkdir -p "${home}/todos"`],
    ['holds the home folder', () => dirname(home), () => `mkdir -p "${dirname(home)}/todos"`],
  ])('still asks when the config folder %s', async (_label, folder, command) => {
    vi.stubEnv('CLAUDE_CONFIG_DIR', folder());
    try {
      const locations = permissionProtectedLocations(join(home, 'userData'), home, join(home, 'managed'), {
        warn: () => {},
      });
      const context = { ...sandboxOn, uncoverablePaths: locations.roots() };
      const { verdict, prompt } = await onPlatform('darwin', () => decided(command(), context));
      expect(prompt.reasonCodes).toContain('protected-location');
      expect(verdict).toBe('ask');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // The `~/.claude` table still protects its listed places when CLAUDE_CONFIG_DIR points into one.
  it.each([
    ['hooks', 'ask'],
    ['skills/s', 'ask'],
    ['profiles/work', 'allow'],
  ])('decides a missing working-state folder of a config folder in ~/.claude/%s: %s', async (place, expected) => {
    const nested = join(claude, place);
    mkdirSync(nested, { recursive: true });
    vi.stubEnv('CLAUDE_CONFIG_DIR', nested);
    try {
      const locations = permissionProtectedLocations(join(home, 'userData'), home, join(home, 'managed'), {
        warn: () => {},
      });
      const context = { ...sandboxOn, uncoverablePaths: locations.roots() };
      const { verdict, prompt } = await onPlatform('darwin', () => decided(`mkdir -p "${nested}/todos"`, context));
      expect(prompt.reasonCodes?.includes('protected-location') ?? false).toBe(expected === 'ask');
      expect(verdict).toBe(expected);
    } finally {
      vi.unstubAllEnvs();
      if (place !== 'hooks') rmSync(join(claude, place.split('/')[0]), { recursive: true, force: true });
    }
  });

  it.each([
    ['a file named like the folder', () => 'echo x > ~/.claude/todos'],
    ['a file named like the folder, beside the mkdir', () => 'mkdir -p ~/.claude/todos; echo x > ~/.claude/todos'],
    ['a file made by touch', () => 'touch ~/.claude/todos'],
    ['a link made in the working directory', () => 'ln ~/.claude/todos/x a'],
    ['a repository made there', () => 'git init ~/.claude/todos'],
    ['a project script named mkdir', () => './evil/mkdir -p ~/.claude/todos'],
    ['mkdir of the config folder alone', () => 'mkdir -p ~/.claude'],
    ['mkdir of the config folder with a mode', () => 'mkdir -m 700 ~/.claude'],
    ['a deletion in the missing folder', () => 'rm ~/.claude/todos/x'],
    ['a move onto the missing folder', () => 'mv a ~/.claude/todos'],
    ['a copy onto the missing folder', () => 'cp -R a ~/.claude/todos'],
    ['a move into the missing folder', () => 'mv a ~/.claude/todos/x'],
    ['a move out of the missing folder', () => 'mv ~/.claude/todos/x a'],
    ['a copy into the missing folder', () => 'cp a ~/.claude/todos/x'],
    ['a sibling with a longer name', () => 'mkdir -p ~/.claude/todos-x'],
    ['a sibling with another case', () => 'mkdir -p ~/.claude/Orchestrations-x'],
    ['a trailing dot', () => 'mkdir -p ~/.claude/todos.'],
    ['a protected name below the missing folder', () => 'mkdir -p ~/.claude/todos/.claude'],
    ['an unlisted folder', () => 'mkdir -p ~/.claude/plans-new'],
    ['an unlisted folder beside a missing one', () => 'mkdir -p ~/.claude/todos ~/.claude/plans-new'],
    ['a longer-named sibling beside a missing one', () => 'mkdir -p ~/.claude/todos ~/.claude/todos-x'],
    ['a nested unlisted folder beside a missing one', () => 'mkdir -p ~/.claude/todos ~/.claude/plans-new/sub'],
    ['a Claude folder deeper below the missing folder', () => 'mkdir -p ~/.claude/todos/.claude/skills'],
    ['a new file in the config folder', () => `echo x > "${claude}/new-file"`],
    ['the config folder removed beside it', () => 'rm -rf ~/.claude; mkdir -p ~/.claude/todos'],
    ['a deletion beside it', () => 'mkdir -p ~/.claude/todos && rm -rf ~/.claude/plans'],
    ['the config folder unlinked beside it', () => 'rmdir ~/.claude; mkdir -p ~/.claude/todos'],
    ['the config folder moved beside it', () => 'mv ~/.claude ~/elsewhere; mkdir -p ~/.claude/todos'],
    ['the config folder changed beside it', () => 'chmod 000 ~/.claude; mkdir -p ~/.claude/todos'],
    ['a write the scan cannot follow beside it', () => '$RUNNER ~/.claude; mkdir -p ~/.claude/todos'],
    ['a copy onto the config folder', () => `cp -R "${project}" ~/.claude; mkdir -p ~/.claude/todos`],
  ])('keeps asking in the sandbox for %s', async (_label, command) => {
    const { verdict } = await onPlatform('darwin', () => decided(command(), sandboxOn));
    expect(verdict).toBe('ask');
  });

  it.each([
    ['.. to settings', () => `echo x > "${claude}/orchestrations/../settings.json"`],
    ['.. to a hook', () => `echo x > "${claude}/orchestrations/../hooks/h.sh"`],
    ['.. to a skill', () => `echo x > "${claude}/todos/../skills/s/SKILL.md"`],
    ['a link to settings', () => `echo x > "${claude}/orchestrations/link"`],
    ['a link to the hooks folder', () => `echo x > "${claude}/orchestrations/dirlink/h.sh"`],
    ['the home config file', () => `echo x > "${home}/.claude.json"`],
    ['settings', () => `echo x > "${claude}/settings.json"`],
  ])('keeps a protected place asking: %s', async (_label, command) => {
    for (const context of [sandboxOn, sandboxOff]) {
      const { verdict, prompt } = await onPlatform('darwin', () => decided(command(), context));
      expect(prompt.reasonCodes, String(context.shellSandbox)).toContain('protected-location');
      expect(verdict).toBe('ask');
    }
  });

  it('asks again once the table lists a working-state name', async () => {
    const table = PROTECTED_PLACES as ProtectedPlace[];
    const added: ProtectedPlace = {
      ...configFolderPlaces().find(place => 'exact' in place.name && place.name.exact === 'rules')!,
      name: { exact: 'todos' },
    };
    table.push(added);
    try {
      for (const command of ['mkdir -p ~/.claude/todos', `echo x > "${claude}/todos"`]) {
        const { verdict, prompt } = await onPlatform('darwin', () => decided(command, sandboxOn));
        expect(prompt.reasonCodes, command).toContain('protected-location');
        expect(verdict, command).toBe('ask');
      }
    } finally {
      table.splice(table.indexOf(added), 1);
    }
  });
});
