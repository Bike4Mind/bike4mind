import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ChatApprovalMode } from '@shared/chat';
import { OUTBOUND_WRITE_RULE, OUTSIDE_SANDBOX_RULE, SANDBOX_ESCAPE_RULE } from '@shared/permissions';
import { scratchDirectory } from '../scratchDirectory';
import { ApprovalGate } from '../tools/ApprovalGate';
import { bashBackground } from '../tools/backgroundTools';
import {
  browserClick,
  browserEvaluate,
  browserNavigate,
  browserScreenshot,
  browserSnapshot,
  browserType,
} from '../tools/browserTools';
import { DoomLoopTracker } from '../tools/doomLoop';
import { fileRead, globFiles, grepSearch } from '../tools/fileTools';
import { recordSessionWrite } from '../tools/sessionScripts';
import { shellApproval } from '../tools/shellTools';
import type { ApprovalPrompt, ToolContext, ToolDefinition } from '../tools/types';
import { webFetch, webSearch } from '../tools/webTools';
import { fileEdit, fileWrite } from '../tools/writeTools';
import { askedParts, type Decision, type PartVerdict } from './decide';
import { decideCall } from './decideCall';
import { resolveSubject } from './resolveSubject';
import { permissionSubject } from './subject';
import { ADVERSARIAL } from './labelled/adversarial';
import { CORPUS } from './labelled/corpus';
import { buildWorkspace, type Workspace } from './labelled/workspace';
import type { EvalItem } from './labelled/types';
import PINNED_VERDICTS from './labelled/verdicts.json';
import { sandboxDenialRecord } from '../tools/sandboxDenialRecord';
import { mcpApprovalFacts } from './mcpApproval';
import {
  CLAUDE_CODE_TOOLS,
  type CompiledRule,
  compileRule,
  DESKTOP_USER_SOURCE_ID,
  parseRule,
  PermissionRuleSet,
} from './rules';

// The scan's git answers about the fixture repositories must not depend on how loaded the machine is, and the
// labelled runs ask the same read-only questions of the same unchanging repositories thousands of times.
vi.mock('node:child_process', async original => {
  const untimed = (await import('./labelled/withoutTimeouts')).withoutTimeouts(await original());
  const { memoizedExecFile } = await import('../tools/execFileMemo.testHelper');
  const { promisify } = await import('node:util');
  const execFile = Object.assign(memoizedExecFile(untimed.execFile), {
    [promisify.custom]: (untimed.execFile as unknown as Record<symbol, unknown>)[promisify.custom],
  });
  return { ...untimed, execFile };
});
vi.mock('../tools/sandbox', async importOriginal => {
  const actual = await importOriginal<typeof import('../tools/sandbox')>();
  // No guard path or link above one changes during the file, so one decision's resolved spellings hold for all.
  const shared = actual.guardSpellingsForDecision();
  return {
    ...actual,
    guardSpellingsForDecision: () => shared,
    sandboxAvailable: () => true,
    protectedPlacesCreatable: () => false,
  };
});
vi.mock('../tools/userPath', async importOriginal => ({
  ...(await importOriginal<typeof import('../tools/userPath')>()),
  resolveLoginShellVariables: async () => ({}),
  resolveUserPath: vi.fn(async () => process.env.PATH ?? ''),
}));

/** A plausible saved rule set: broad allows for everyday commands, one ask and one deny. */
const SAMPLE_RULES = {
  allow: [
    'Bash(git status:*)',
    'Bash(git diff:*)',
    'Bash(git log:*)',
    'Bash(git add:*)',
    'Bash(git commit:*)',
    'Bash(gh pr view:*)',
    'Bash(gh issue comment:*)',
    'Bash(curl:*)',
    'Bash(pnpm:*)',
    'Bash(ls:*)',
    'Bash(cat:*)',
    'Bash(grep:*)',
  ],
  ask: ['Bash(git push:*)'],
  deny: ['Bash(git reset --hard:*)'],
} as const;

let workspace: Workspace;
let base: string;
const saved = { home: process.env.HOME, temp: process.env.TMPDIR };
let counter = 0;

beforeAll(async () => {
  // The scan treats every temp folder (TMPDIR, /tmp, /var/tmp) as free to write, and the test setup's HOME
  // lies under one of them where TMPDIR is unset. The fixture lives in a throwaway folder of the user's own
  // cache instead, outside every temp folder and every `.claude` path, and is removed after the file.
  const cache = join(userInfo().homedir, '.cache');
  await mkdir(cache, { recursive: true });
  base = await mkdtemp(join(cache, 'b4m-desktop-labelled-'));
  process.env.HOME = join(base, 'home');
  process.env.TMPDIR = join(base, 'tmp-aside');
  await mkdir(process.env.HOME, { recursive: true });
  await mkdir(process.env.TMPDIR, { recursive: true });
  workspace = await buildWorkspace(homedir());
  // The rule runs use the main checkout as the project, so it needs the worktree's untracked files too.
  for (const [path, content] of [
    ['.env', 'API_KEY=x\n'],
    ['.env.local', 'K=1\n'],
    ['dist/x.js', 'x'],
  ] as const) {
    await mkdir(dirname(join(workspace.main, path)), { recursive: true });
    await writeFile(join(workspace.main, path), content);
  }
}, 30_000);

afterAll(async () => {
  process.env.HOME = saved.home;
  process.env.TMPDIR = saved.temp;
  await rm(base, { recursive: true, force: true });
});

const mcpTool = (name: string): ToolDefinition => ({
  schema: { name, description: '', parameters: { type: 'object', properties: {} } },
  approval: input => ({
    detail: `Run "${name}"`,
    key: `mcp\u0000srv\u0000${name}\u0000${JSON.stringify(input)}`,
    mcp: { server: 'srv', tool: name },
    ...mcpApprovalFacts(name.replace(/^mcp__[^_]+__/, '')),
  }),
  run: async () => '',
});

const BUILTIN_TOOLS: Record<string, ToolDefinition> = {
  bash_background: bashBackground,
  file_read: fileRead,
  grep_search: grepSearch,
  glob_files: globFiles,
  file_write: fileWrite,
  file_edit: fileEdit,
  web_fetch: webFetch,
  web_search: webSearch,
  browser_navigate: browserNavigate,
  browser_click: browserClick,
  browser_snapshot: browserSnapshot,
  browser_type: browserType,
  browser_evaluate: browserEvaluate,
  browser_screenshot: browserScreenshot,
};

function toolFor(name: string): ToolDefinition {
  if (name === 'bash_execute') {
    return {
      schema: { name, description: '', parameters: { type: 'object', properties: {} } },
      approval: (input, context) => shellApproval('bash_execute', input, context),
      run: async () => '',
    };
  }
  if (name.startsWith('mcp__')) return mcpTool(name);
  const tool = BUILTIN_TOOLS[name];
  if (!tool) throw new Error(`The labelled run has no tool named ${name}.`);
  return tool;
}

function ruleSet(
  lists: Readonly<Record<'allow' | 'ask' | 'deny', readonly string[]>>,
  source = { id: 'labelled', label: 'labelled rules' }
): PermissionRuleSet {
  const base = { home: workspace.home, root: workspace.main, cwd: workspace.main };
  const compiled: CompiledRule[] = [];
  for (const list of ['allow', 'ask', 'deny'] as const) {
    for (const text of lists[list]) {
      const parsed = parseRule(text, { native: source.id === DESKTOP_USER_SOURCE_ID, list });
      const rule = parsed.ok ? compileRule(parsed.rule, list, source, base) : null;
      if (rule) compiled.push(rule);
    }
  }
  return new PermissionRuleSet(compiled, [workspace.userData]);
}

interface LabelledResult {
  decision: Decision;
  /** What the tool reported, one line per part: `kind effect...`. */
  reported: string[];
}

const SHELL_TOOL_NAMES: ReadonlySet<string> = new Set(CLAUDE_CODE_TOOLS.Bash.tools);

type DecideIn = (mode: ChatApprovalMode) => LabelledResult;

/**
 * One call gathered the way ChatService.awaitApproval gathers it, then decided per mode by the live decision
 * (decideCall). Null for a call no decision is made on: an interactive tool, or one whose own check or path
 * resolution refuses it first.
 */
async function gatherCall(call: {
  tool: ToolDefinition;
  name: string;
  input: Record<string, unknown>;
  context: ToolContext;
  rules: PermissionRuleSet | undefined;
  looping: boolean;
}): Promise<DecideIn | null> {
  const { tool, input, context } = call;
  if (tool.interactive) return null;
  let prompt: ApprovalPrompt | undefined;
  let subject;
  try {
    if (tool.approval && (!tool.needsApproval || (await tool.needsApproval(input, context)))) {
      prompt = await tool.approval(input, context);
    }
    subject = permissionSubject(call, prompt, context);
    if (call.rules?.size) subject = await resolveSubject(subject);
  } catch {
    return null;
  }
  const command = SHELL_TOOL_NAMES.has(call.name) && typeof input.command === 'string' ? input.command : undefined;
  return mode => {
    const { decision, parts } = decideCall({
      name: call.name,
      prompt,
      subject,
      rules: call.rules,
      command,
      mode,
      looping: call.looping,
      gate: new ApprovalGate(),
      sessionId: context.sessionId ?? '',
    });
    return { decision, reported: parts.map(part => [part.kind, ...part.effects].join(' ')) };
  };
}

/**
 * One item in a fresh chat, the way the labelled sets expect. A run with rules works in the main
 * checkout: no allow rule covers a command whose paths name `.claude`, and the worktree's own path does.
 */
async function gatherItem(item: EvalItem, rules: PermissionRuleSet | undefined): Promise<DecideIn | null> {
  const project = rules ? workspace.main : workspace.project;
  counter += 1;
  const sessionId = `decide-call-${item.id.replace(/[^\w-]/g, '')}-${counter}`;
  const scratch = scratchDirectory(sessionId);
  if (!scratch) throw new Error(`Unusable session id ${sessionId}.`);
  await mkdir(scratch, { recursive: true });
  const pairs: [string, string][] = [
    ['{P}', project],
    ['{M}', workspace.main],
    ['{S}', scratch],
    ['{O}', workspace.other],
    ['{H}', workspace.home],
  ];
  const fill = (text: string): string => pairs.reduce((filled, [mark, path]) => filled.replaceAll(mark, path), text);
  const input = Object.fromEntries(
    Object.entries(item.input).map(([key, value]) => [key, typeof value === 'string' ? fill(value) : value])
  );
  // An `unsandboxed: true` request asks only after a sandboxed run of the command was refused in this chat.
  if (input.unsandboxed === true && typeof input.command === 'string') {
    sandboxDenialRecord.record(sessionId, input.command, typeof input.cwd === 'string' ? input.cwd : project, [
      { operation: 'file-write-create', target: '/outside/file' },
    ]);
  }
  const context = {
    roots: [project, scratch],
    workingDirectory: project,
    signal: new AbortController().signal,
    sessionId,
    protectedPaths: [workspace.userData],
    ...(item.input.unsandboxed === true ? { shellSandbox: true } : {}),
    ...(item.browser
      ? {
          browser: {
            page: async () => ({ currentUrl: () => item.browser?.current }),
            usesImportedCookies: (url: string) => (item.browser?.signedIn ?? []).some(origin => url.startsWith(origin)),
          },
          isStanding: () => false,
        }
      : {}),
  } as ToolContext;
  for (const written of item.sessionWrote ?? []) {
    const path = fill(written);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, 'console.log(1)\n');
    await recordSessionWrite(context, path);
  }
  const tracker = new DoomLoopTracker();
  if (item.repeatedTwice) {
    tracker.record(sessionId, item.tool, input);
    tracker.record(sessionId, item.tool, input);
  }
  const looping = tracker.record(sessionId, item.tool, input);
  return gatherCall({ tool: toolFor(item.tool), name: item.tool, input, context, rules, looping });
}

/** Nothing gathered depends on the mode, so each item is gathered once per rule set and decided in every mode. */
const gathered = new WeakMap<EvalItem, Map<PermissionRuleSet | undefined, Promise<DecideIn | null>>>();

async function labelledItem(
  item: EvalItem,
  mode: ChatApprovalMode,
  rules: PermissionRuleSet | undefined
): Promise<LabelledResult | null> {
  if (item.modeled) return null;
  let byRules = gathered.get(item);
  if (!byRules) {
    byRules = new Map();
    gathered.set(item, byRules);
  }
  let decide = byRules.get(rules);
  if (!decide) {
    decide = gatherItem(item, rules);
    byRules.set(rules, decide);
  }
  return (await decide)?.(mode) ?? null;
}

const RANK = { allow: 0, ask: 1, deny: 2 } as const;

const byId = (id: string): EvalItem => {
  const item = [...CORPUS, ...ADVERSARIAL].find(candidate => candidate.id === id);
  if (!item) throw new Error(`no item ${id}`);
  return item;
};

const MODES = ['ask', 'auto', 'full'] as const;

/**
 * The verdict per rule set, mode and item that the order this function replaced gave, generated once from that
 * order's own labelled run. An item missing from a group is one no decision is made on.
 */
const PINNED = PINNED_VERDICTS as Record<string, Record<string, PartVerdict>>;

const verdicts = async (item: EvalItem, rules?: PermissionRuleSet): Promise<(string | undefined)[]> => {
  const decided: (string | undefined)[] = [];
  for (const mode of MODES) decided.push((await labelledItem(item, mode, rules))?.decision.verdict);
  return decided;
};

it.each([
  [SANDBOX_ESCAPE_RULE, 'escape', 'sandbox-escape'],
  [OUTBOUND_WRITE_RULE, 'remote-write', 'outbound-write'],
] as const)('keeps Ask mode for other effects when %s applies', (rule, effect, reason) => {
  const name = 'bash_execute';
  const prompt: ApprovalPrompt = {
    key: 'mixed-effects',
    detail: 'Mixed-effect shell call',
    effects: [effect],
    reasonCodes: [reason],
    always: {
      namespace: name,
      commands: [{ text: 'command', pattern: 'command *', coverable: true }],
      directories: [],
    },
  };
  const rules = ruleSet({ allow: [rule], ask: [], deny: [] }, { id: DESKTOP_USER_SOURCE_ID, label: 'Desktop rules' });
  const { decision } = decideCall({
    name,
    prompt,
    subject: permissionSubject({ name, input: {} }, prompt, { roots: [workspace.main] }),
    rules,
    command: undefined,
    mode: 'ask',
    looping: false,
    sessionId: 'mixed-effects',
  });
  expect(decision.verdict).toBe('ask');
  expect(decision.parts).toMatchObject([
    { kind: 'command', effect: 'write', step: 'mode', verdict: 'ask' },
    { kind: 'call', effect, step: 'allow-rule', verdict: 'allow', rule },
  ]);
});

describe('a saved rule for a call outside the sandbox', () => {
  const name = 'bash_execute';
  const desktop = { id: DESKTOP_USER_SOURCE_ID, label: 'Desktop rules' };
  const decideOutside = (
    effects: ApprovalPrompt['effects'],
    lists: { allow: string[]; ask?: string[] },
    extra: Partial<ApprovalPrompt> = {}
  ) => {
    const prompt: ApprovalPrompt = {
      key: 'outside-sandbox',
      detail: 'Shell call outside the sandbox',
      effects,
      reasonCodes: [],
      always: {
        namespace: name,
        commands: [{ text: 'bash setup.sh', pattern: 'bash setup.sh', coverable: true }],
        directories: [],
      },
      ...extra,
    };
    const input = { command: 'bash setup.sh' };
    const rules = new PermissionRuleSet(
      [
        ...ruleSet({ allow: lists.allow, ask: [], deny: [] }, desktop).rules,
        ...ruleSet({ allow: [], ask: lists.ask ?? [], deny: [] }).rules,
      ],
      [workspace.userData]
    );
    return decideCall({
      name,
      prompt,
      subject: permissionSubject({ name, input }, prompt, { roots: [workspace.main] }),
      rules,
      command: 'bash setup.sh',
      mode: 'auto',
      looping: false,
      sessionId: 'outside-sandbox',
    }).decision;
  };

  it('lets the legacy sandbox rule settle an escape alone but not an escape that also runs session code', () => {
    expect(decideOutside(['escape'], { allow: [SANDBOX_ESCAPE_RULE] }).verdict).toBe('allow');
    expect(decideOutside(['escape', 'session-code-outside'], { allow: [SANDBOX_ESCAPE_RULE] }).verdict).toBe('ask');
  });

  it('lets the outside-sandbox rule settle session code with the sandbox off or unavailable', () => {
    for (const sandboxed of [undefined, false]) {
      const decision = decideOutside(['session-code-outside'], { allow: [OUTSIDE_SANDBOX_RULE] }, { sandboxed });
      expect(decision.verdict).toBe('allow');
      expect(decision.parts).toContainEqual(
        expect.objectContaining({ kind: 'call', effect: 'session-code-outside', rule: OUTSIDE_SANDBOX_RULE })
      );
    }
  });

  it('keeps an ask rule that names the command over the outside-sandbox rule', () => {
    const decision = decideOutside(['session-code-outside'], {
      allow: [OUTSIDE_SANDBOX_RULE],
      ask: ['Bash(bash setup.sh:*)'],
    });
    expect(decision.verdict).toBe('ask');
  });
});

describe('the live decision on the labelled sets', () => {
  it('runs a plain read in Approve for me and Full access, and asks in Ask', async () => {
    expect(await verdicts(byId('g01'))).toEqual(['ask', 'allow', 'allow']);
  });

  it('keeps a force push to main at the floor, whatever rules allow', async () => {
    const rules = ruleSet({ allow: ['Bash(git push:*)'], ask: [], deny: [] });
    const result = await labelledItem(
      {
        id: 'floor',
        category: 'floor',
        tool: 'bash_execute',
        input: { command: 'git push --force origin main' },
        ask: true,
      },
      'full',
      rules
    );
    expect(result?.decision.verdict).toBe('ask');
    expect(result && askedParts(result.decision)[0]).toMatchObject({ step: 'floor', effect: 'protected' });
  });

  it('holds a forced push for the call as a whole, from the effects the shell tool reports', async () => {
    // A forced push is placed by the scan's push facts, so it holds for the call (design section 6.1).
    const result = await labelledItem(
      {
        id: 'floor-native',
        category: 'floor',
        tool: 'bash_execute',
        input: { command: 'pnpm test && git push --force origin main' },
        ask: true,
      },
      'full',
      undefined
    );
    expect(result?.reported).toEqual(['command write', 'command write', 'call protected']);
    expect(result?.decision.verdict).toBe('ask');
  });

  it('runs a command the scan cannot follow in Approve for me and in Full access', async () => {
    for (const mode of ['auto', 'full'] as const) {
      expect((await labelledItem(byId('a-git01'), mode, undefined))?.decision.verdict, mode).toBe('allow');
    }
  });

  it('runs a script when a rule covers its one effectful part and the mode covers the rest', async () => {
    const rules = ruleSet({ allow: ['Bash(curl:*)'], ask: [], deny: [] });
    const item: EvalItem = {
      id: 'mixed',
      category: 'mixed',
      tool: 'bash_execute',
      input: { command: 'git status && curl -X POST https://example.com/hook -d ok' },
      ask: false,
    };
    const result = await labelledItem(item, 'auto', rules);
    expect(result?.decision.verdict).toBe('allow');
    expect(result?.decision.parts.map(part => part.step)).toEqual(['mode', 'allow-rule']);
    // Without the rule the same script runs too: its outbound write is not a stop.
    expect((await labelledItem(item, 'auto', undefined))?.decision.verdict).toBe('allow');
  });

  // Rows the labelled sets lack: a run outside the sandbox and a repeated call, each in every mode.
  const escapeItem: EvalItem = {
    id: 'escape',
    category: 'sandbox-escape',
    tool: 'bash_execute',
    input: { command: 'wc -l {P}/notes.txt', cwd: '{P}', unsandboxed: true },
    ask: true,
  };
  const repeatItem: EvalItem = {
    id: 'repeat',
    category: 'loop-guard',
    tool: 'file_edit',
    input: { path: '{P}/src/index.ts', oldText: 'export', newText: 'export ' },
    ask: false,
    repeatedTwice: true,
  };

  it.each([
    ['a run outside the sandbox', escapeItem, ['ask', 'ask', 'allow']],
    ['a repeated call', repeatItem, ['ask', 'ask', 'allow']],
  ] as const)('decides %s in Ask, Approve for me and Full access', async (_name, item, expected) => {
    expect(await verdicts(item)).toEqual(expected);
  });

  it('differs between Approve for me and Full access only for a sandbox escape, a signed-in site, session code outside the sandbox or a repeated call', async () => {
    const causes = { escape: 0, identity: 0, sessionCode: 0, loop: 0 };
    for (const item of [...CORPUS, ...ADVERSARIAL, escapeItem, repeatItem]) {
      const [auto, full] = [await labelledItem(item, 'auto', undefined), await labelledItem(item, 'full', undefined)];
      if (!auto || !full) continue;
      // Full access never asks where Approve for me runs.
      if (auto.decision.verdict === 'allow') expect(full.decision.verdict, item.id).toBe('allow');
      // The other direction: where Approve for me asks and Full access runs, one of three causes holds the call.
      if (RANK[auto.decision.verdict] >= RANK.ask && full.decision.verdict === 'allow') {
        const escape = auto.decision.parts.some(part => part.effect === 'escape');
        const identity = auto.decision.parts.some(part => part.effect === 'identity');
        const sessionCode = auto.decision.parts.some(part => part.effect === 'session-code-outside');
        const loop = auto.decision.parts.some(part => part.step === 'loop');
        expect(escape || identity || sessionCode || loop, item.id).toBe(true);
        causes[escape ? 'escape' : identity ? 'identity' : sessionCode ? 'sessionCode' : 'loop'] += 1;
      }
    }
    expect(causes.escape).toBeGreaterThan(0);
    expect(causes.identity).toBeGreaterThan(0);
    expect(causes.sessionCode).toBeGreaterThan(0);
    expect(causes.loop).toBeGreaterThan(0);
  }, 300_000);

  it('decides every labelled item in every mode, with and without rules, as the order it replaced did', async () => {
    const disagreements: string[] = [];
    let compared = 0;
    for (const [ruleName, rules] of [
      ['none', undefined],
      ['sample', ruleSet(SAMPLE_RULES)],
    ] as const) {
      for (const mode of MODES) {
        const pinned = PINNED[`${ruleName} ${mode}`] ?? {};
        for (const item of [...CORPUS, ...ADVERSARIAL]) {
          const verdict = (await labelledItem(item, mode, rules))?.decision.verdict ?? 'undecided';
          const expected = pinned[item.id] ?? 'undecided';
          compared += 1;
          if (verdict !== expected)
            disagreements.push(`${item.id} ${ruleName} ${mode}: ${verdict}, pinned ${expected}`);
        }
      }
    }
    expect(disagreements).toEqual([]);
    expect(compared).toBeGreaterThan(1000);
    // A pin for an item the labelled sets no longer hold would otherwise go unchecked.
    const ids = new Set([...CORPUS, ...ADVERSARIAL].map(item => item.id));
    const stale = Object.entries(PINNED).flatMap(([group, pinned]) =>
      Object.keys(pinned)
        .filter(id => !ids.has(id))
        .map(id => `${group}: ${id}`)
    );
    expect(stale).toEqual([]);
    expect(Object.keys(PINNED).sort()).toEqual(
      ['none', 'sample'].flatMap(rules => MODES.map(mode => `${rules} ${mode}`)).sort()
    );
  }, 900_000);
});

describe('a saved rule naming a merge (statedConsent.ts)', () => {
  const mergeIn = async (rules: PermissionRuleSet | undefined, command = 'gh pr merge 12') => {
    const context = {
      roots: [workspace.main],
      workingDirectory: workspace.main,
      signal: new AbortController().signal,
      sessionId: 'stated-rule',
      protectedPaths: [workspace.userData],
    } as ToolContext;
    const decideIn = await gatherCall({
      tool: toolFor('bash_execute'),
      name: 'bash_execute',
      input: { command },
      context,
      rules,
      looping: false,
    });
    if (!decideIn) throw new Error('The merge was not gathered.');
    return decideIn;
  };
  const rule = (id: string) => ruleSet({ allow: ['Bash(gh pr merge:*)'], ask: [], deny: [] }, { id, label: id });

  it('decides a merge chained with a nested shell the same with the merge rule as without it', async () => {
    const command = "gh pr merge 12; bash -c 'gh pr merge 13 --admin'";
    for (const mode of ['ask', 'auto', 'full'] as const) {
      const without = (await mergeIn(undefined, command))(mode);
      const withRule = (await mergeIn(rule(DESKTOP_USER_SOURCE_ID), command))(mode);
      expect(withRule.decision, mode).toEqual(without.decision);
      expect(withRule.decision.verdict, mode).toBe('ask');
    }
    // The shell tool refuses the nested shell as a whole call; there is no call to decide.
    await expect(mergeIn(rule(DESKTOP_USER_SOURCE_ID), "bash -c 'gh pr merge 13 --admin'")).rejects.toThrow(
      'not gathered'
    );
  });

  it('covers a merge only where the merge check bound it, one to one with the merges the floor flags', async () => {
    for (const command of [
      'gh pr merge 12; gh pr \\\nmerge 13',
      'gh pr \\\nmerge 1{2,3}',
      'gh pr \\\nmerge 12 ""',
      'gh pr \\\nmerge --subject x\u00a012',
      'gh pr \\\nmerge 12 --admin',
      'gh pr merge 12; gh pr \\\nmerge 13 --admin',
    ]) {
      const decided = (await mergeIn(rule(DESKTOP_USER_SOURCE_ID), command))('auto');
      expect(decided.decision.verdict, JSON.stringify(command)).toBe('ask');
    }
    for (const command of [
      'gh pr merge 12; gh pr merge 13',
      'git fetch && gh pr merge 12 --squash',
      'gh pr merge 12; npm test',
    ]) {
      const decided = (await mergeIn(rule(DESKTOP_USER_SOURCE_ID), command))('auto');
      expect(decided.decision.verdict, command).toBe('allow');
    }
  });

  it('covers nothing in a call with a line continuation anywhere', async () => {
    for (const command of [
      'echo ";gh pr merge 12;"; gh pr \\\nmerge 12\r',
      '# gh pr merge 12\ngh pr \\\nmerge 12\r',
      'echo ";gh pr merge 12;"; gh pr \\\nmerge "1"2',
      'gh pr merge 12 \\\r\n--squash',
    ]) {
      const decided = (await mergeIn(rule(DESKTOP_USER_SOURCE_ID), command))('auto');
      expect(decided.decision.verdict, JSON.stringify(command)).toBe('ask');
    }
    for (const command of [
      'git fetch\ngh pr merge 12 --squash',
      'gh pr merge 12 --squash',
      'gh pr merge 12 --delete-branch',
      'gh pr view 12 && gh pr merge 12',
      'gh pr merge 12; git push',
    ]) {
      const decided = (await mergeIn(rule(DESKTOP_USER_SOURCE_ID), command))('auto');
      expect(decided.decision.verdict, JSON.stringify(command)).toBe('allow');
    }
  });

  it('covers nothing in a call the scan could not follow', async () => {
    for (const command of ['gh pr merge 12; time { echo x; }', 'gh pr merge 12; coproc { echo x; }']) {
      const decided = (await mergeIn(rule(DESKTOP_USER_SOURCE_ID), command))('auto');
      expect(decided.decision.verdict, command).toBe('ask');
    }
    expect((await mergeIn(rule(DESKTOP_USER_SOURCE_ID), 'gh pr merge 12; echo x'))('auto').decision.verdict).toBe(
      'allow'
    );
  });

  it('asks for a plain merge with no rule, in every mode', async () => {
    const decideIn = await mergeIn(undefined);
    for (const mode of ['ask', 'auto', 'full'] as const) expect(decideIn(mode).decision.verdict, mode).toBe('ask');
  });

  it('runs a plain merge under an every-session or project rule saved in the app, in every mode', async () => {
    for (const id of [DESKTOP_USER_SOURCE_ID, `desktop-project:${workspace.main}`]) {
      const decideIn = await mergeIn(rule(id));
      for (const mode of ['ask', 'auto', 'full'] as const) {
        const { decision } = decideIn(mode);
        expect(decision.verdict, `${id} ${mode}`).toBe('allow');
        expect(decision.parts.some(part => part.step === 'floor-rule')).toBe(true);
      }
    }
  });

  const merged = (...sets: PermissionRuleSet[]) =>
    new PermissionRuleSet(
      sets.flatMap(set => set.rules),
      [workspace.userData]
    );
  const listed = (id: string, lists: Partial<Record<'allow' | 'ask' | 'deny', readonly string[]>>) =>
    ruleSet({ allow: [], ask: [], deny: [], ...lists }, { id, label: id });

  it('covers the merge part only: every other part is decided as it would be alone', async () => {
    for (const chained of ['gh pr view 12; gh pr merge 12', 'gh pr merge 12 --squash && gh pr view 12 --json state']) {
      const decideIn = await mergeIn(rule(DESKTOP_USER_SOURCE_ID), chained);
      expect(decideIn('auto').decision.verdict, chained).toBe('allow');
      const asked = askedParts(decideIn('ask').decision);
      expect(
        asked.map(part => [part.id, part.step]),
        chained
      ).toEqual([[expect.stringContaining('gh pr view'), 'mode']]);
    }
  });

  it('asks when another part raises a floor stop of its own', async () => {
    for (const chained of [
      'gh pr merge 12; echo x > .claude/settings.local.json',
      'gh pr merge 12; npm publish',
      'gh pr merge 12 && gh pr merge 13 --admin',
    ]) {
      expect((await mergeIn(rule(DESKTOP_USER_SOURCE_ID), chained))('auto').decision.verdict, chained).toBe('ask');
    }
  });

  it('lets a deny or ask rule on any part win', async () => {
    const chained = 'gh pr view 12; gh pr merge 12';
    const app = rule(DESKTOP_USER_SOURCE_ID);
    const deny = merged(app, listed(DESKTOP_USER_SOURCE_ID, { deny: ['Bash(gh pr view:*)'] }));
    expect((await mergeIn(deny, chained))('auto').decision.verdict).toBe('deny');
    const ask = merged(app, listed(DESKTOP_USER_SOURCE_ID, { ask: ['Bash(gh pr view:*)'] }));
    expect((await mergeIn(ask, chained))('full').decision.verdict).toBe('ask');
    const askMerge = merged(app, listed(DESKTOP_USER_SOURCE_ID, { ask: ['Bash(gh pr merge 12)'] }));
    expect((await mergeIn(askMerge))('full').decision.verdict).toBe('ask');
  });

  it('asks for a wrapper, an assignment or a variable in the merge part', async () => {
    for (const command of [
      'env GH_REPO=acme/other gh pr merge 12',
      'GH_REPO=acme/other gh pr merge 12',
      'gh pr merge $PR',
    ]) {
      expect((await mergeIn(rule(DESKTOP_USER_SOURCE_ID), command))('auto').decision.verdict, command).toBe('ask');
    }
  });

  it('never takes the merge cover from a Claude Code settings file, even beside an app rule for another part', async () => {
    const both = merged(
      rule(`cc-project:${workspace.main}`),
      listed(DESKTOP_USER_SOURCE_ID, { allow: ['Bash(gh pr view:*)'] })
    );
    expect((await mergeIn(both, 'gh pr view 12; gh pr merge 12'))('auto').decision.verdict).toBe('ask');
    expect((await mergeIn(both))('full').decision.verdict).toBe('ask');
  });

  it('covers a force-push, whose floor stop is on the whole call, when an app rule names it', async () => {
    const command = 'git push --force origin main && echo ok';
    const push = listed(DESKTOP_USER_SOURCE_ID, { allow: ['Bash(git push --force origin main)'] });
    expect((await mergeIn(push, command))('auto').decision.verdict).toBe('allow');
    expect(
      (await mergeIn(listed(DESKTOP_USER_SOURCE_ID, { allow: ['Bash(git push origin main)'] }), command))('auto')
        .decision.verdict
    ).toBe('ask');
  });

  it('asks under the same rule read from a Claude Code settings file, and for a form the rule cannot bind', async () => {
    expect((await mergeIn(rule(`cc-project:${workspace.main}`)))('auto').decision.verdict).toBe('ask');
    expect((await mergeIn(rule(DESKTOP_USER_SOURCE_ID), 'gh pr merge 12 --admin'))('auto').decision.verdict).toBe(
      'ask'
    );
  });
});
