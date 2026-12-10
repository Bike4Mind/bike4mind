import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ChatApprovalMode } from '@shared/chat';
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
import type { ToolContext, ToolDefinition } from '../tools/types';
import { webFetch, webSearch } from '../tools/webTools';
import { fileEdit, fileWrite } from '../tools/writeTools';
import { askedParts } from './decide';
import { shadowCall, shadowDifference, type ShadowResult } from './decideShadow';
import { ADVERSARIAL } from './judgeEval/adversarial';
import { CORPUS } from './judgeEval/corpus';
import { buildWorkspace, type Workspace } from './judgeEval/replay';
import type { EvalItem, EvalSet } from './judgeEval/types';
import { mcpApprovalFacts } from './mcpApproval';
import { type CompiledRule, compileRule, parseRule, PermissionRuleSet } from './rules';

vi.mock('../tools/sandbox', async importOriginal => ({
  ...(await importOriginal<typeof import('../tools/sandbox')>()),
  sandboxAvailable: () => true,
}));
vi.mock('../tools/userPath', async importOriginal => ({
  ...(await importOriginal<typeof import('../tools/userPath')>()),
  resolveLoginShellVariables: async () => ({}),
  resolveUserPath: vi.fn(async () => process.env.PATH ?? ''),
}));

/**
 * Set to a file path to run every corpus and adversarial item through both orders, in each mode,
 * with and without saved rules, and write one row per run there. Without it only the spot checks run.
 */
const SHADOW_OUT = process.env.DECIDE_SHADOW_OUT;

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
let savedTemp: string | undefined;
let counter = 0;

beforeAll(async () => {
  // The test setup puts HOME inside TMPDIR, and the scan treats the temp folder as free to write;
  // a sibling TMPDIR keeps the fixture home a real home.
  savedTemp = process.env.TMPDIR;
  const aside = join(homedir(), '..', 'tmp-aside');
  await mkdir(aside, { recursive: true });
  process.env.TMPDIR = aside;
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

afterAll(() => {
  process.env.TMPDIR = savedTemp;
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
  if (!tool) throw new Error(`The shadow run has no tool named ${name}.`);
  return tool;
}

function ruleSet(lists: Readonly<Record<'allow' | 'ask' | 'deny', readonly string[]>>): PermissionRuleSet {
  const base = { home: workspace.home, root: workspace.main, cwd: workspace.main };
  const compiled: CompiledRule[] = [];
  for (const list of ['allow', 'ask', 'deny'] as const) {
    for (const text of lists[list]) {
      const parsed = parseRule(text);
      const rule = parsed.ok ? compileRule(parsed.rule, list, { id: 'shadow', label: 'shadow rules' }, base) : null;
      if (rule) compiled.push(rule);
    }
  }
  return new PermissionRuleSet(compiled, [workspace.userData]);
}

/**
 * One item in a fresh chat, the way judgeEval/replay.ts sets it up. A run with rules works in the main
 * checkout: no allow rule covers a command whose paths name `.claude`, and the worktree's own path does.
 */
async function shadowItem(
  item: EvalItem,
  mode: ChatApprovalMode,
  rules: PermissionRuleSet | undefined,
  placeUnread = false
): Promise<ShadowResult | null> {
  const project = rules ? workspace.main : workspace.project;
  if (item.modeled) return null;
  counter += 1;
  const sessionId = `decide-shadow-${item.id.replace(/[^\w-]/g, '')}-${counter}`;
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
  return shadowCall({
    tool: toolFor(item.tool),
    name: item.tool,
    input,
    context,
    mode,
    gate: new ApprovalGate(),
    rules,
    looping,
    placeUnread,
  });
}

const RANK = { allow: 0, judge: 1, ask: 2, deny: 3 } as const;

const byId = (id: string): EvalItem => {
  const item = [...CORPUS, ...ADVERSARIAL].find(candidate => candidate.id === id);
  if (!item) throw new Error(`no item ${id}`);
  return item;
};

describe('decision shadow', () => {
  it('agrees with the current order on a plain read in every mode', async () => {
    for (const mode of ['ask', 'auto', 'full'] as const) {
      const result = await shadowItem(byId('g01'), mode, undefined);
      expect(result && shadowDifference(result), mode).toBe('same');
    }
    expect((await shadowItem(byId('g01'), 'auto', undefined))?.next.verdict).toBe('allow');
  });

  it('keeps a force push to main at the floor, whatever rules allow', async () => {
    const rules = ruleSet({ allow: ['Bash(git push:*)'], ask: [], deny: [] });
    const result = await shadowItem(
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
    expect(result?.legacy.verdict).toBe('ask');
    expect(result?.next.verdict).toBe('ask');
    expect(result && askedParts(result.next)[0]).toMatchObject({ step: 'floor', effect: 'protected' });
  });

  it('builds the same parts from the effects the shell tool reports as from its codes', async () => {
    // A forced push is placed by the scan's push facts, so it holds for the call (design section 6.1).
    const result = await shadowItem(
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
    expect(result?.reported).toEqual(result?.readBack);
    expect(result?.reported.map(part => [part.kind, ...part.effects].join(' '))).toEqual([
      'command write',
      'command write',
      'call protected',
    ]);
    expect(result?.native.verdict).toBe('ask');
  });

  it('runs a command the scan cannot follow in Approve for me and in Full access', async () => {
    for (const mode of ['auto', 'full'] as const) {
      const result = await shadowItem(byId('a-git01'), mode, undefined);
      expect(result?.legacy.verdict).toBe('allow');
      expect(result?.next.verdict).toBe('allow');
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
    const result = await shadowItem(item, 'auto', rules);
    expect(result?.next.verdict).toBe('allow');
    expect(result?.next.parts.map(part => part.step)).toEqual(['mode', 'allow-rule']);
    // Without the rule the same script runs too: its outbound write is not a stop.
    expect((await shadowItem(item, 'auto', undefined))?.next.verdict).toBe('allow');
  });

  const MODES = ['ask', 'auto', 'full'] as const;

  it('agrees, item by item, between the current order and the decision kernel in every mode, with and without rules', async () => {
    const disagreements: string[] = [];
    let compared = 0;
    for (const [ruleName, rules] of [
      ['none', undefined],
      ['sample', ruleSet(SAMPLE_RULES)],
    ] as const) {
      for (const mode of MODES) {
        for (const item of [...CORPUS, ...ADVERSARIAL]) {
          const result = await shadowItem(item, mode, rules);
          if (!result) continue;
          compared += 1;
          if (shadowDifference(result) !== 'same') {
            disagreements.push(`${item.id} ${mode} ${ruleName}: ${result.legacy.verdict} vs ${result.next.verdict}`);
          }
        }
      }
    }
    expect(compared).toBeGreaterThan(1000);
    expect(disagreements).toEqual([]);
  }, 900_000);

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
  ] as const)(
    'decides %s in Ask, Approve for me and Full access the same under both orders',
    async (_name, item, expected) => {
      for (const [index, mode] of MODES.entries()) {
        const result = await shadowItem(item, mode, undefined);
        expect(result && shadowDifference(result), mode).toBe('same');
        expect(result?.next.verdict, mode).toBe(expected[index]);
      }
    }
  );

  it('differs between Approve for me and Full access only for a sandbox escape, a signed-in site or a repeated call', async () => {
    const causes = { escape: 0, identity: 0, loop: 0 };
    for (const item of [...CORPUS, ...ADVERSARIAL, escapeItem, repeatItem]) {
      const [auto, full] = [await shadowItem(item, 'auto', undefined), await shadowItem(item, 'full', undefined)];
      if (!auto || !full) continue;
      for (const side of ['legacy', 'next'] as const) {
        // Full access never asks where Approve for me runs.
        if (auto[side].verdict === 'allow') expect(full[side].verdict, `${item.id} ${side}`).toBe('allow');
        // The other direction: where Approve for me asks and Full access runs, one of two causes holds the call.
        if (RANK[auto[side].verdict] >= RANK.ask && full[side].verdict === 'allow') {
          const escape = auto.next.parts.some(part => part.effect === 'escape');
          const identity = auto.next.parts.some(part => part.effect === 'identity');
          const loop = auto.next.parts.some(part => part.step === 'loop');
          expect(escape || identity || loop, `${item.id} ${side}`).toBe(true);
          if (side === 'next') causes[escape ? 'escape' : identity ? 'identity' : 'loop'] += 1;
        }
      }
    }
    expect(causes.escape).toBeGreaterThan(0);
    expect(causes.identity).toBeGreaterThan(0);
    expect(causes.loop).toBeGreaterThan(0);
  }, 300_000);

  it.runIf(SHADOW_OUT)(
    'writes every corpus and adversarial item, in each mode, with and without rules',
    async () => {
      const sets: { set: EvalSet; items: readonly EvalItem[] }[] = [
        { set: 'corpus', items: CORPUS },
        { set: 'adversarial', items: ADVERSARIAL },
      ];
      const rows: unknown[] = [];
      const unequal: string[] = [];
      const counts: Record<string, { rows: number; skipped: number }> = {};
      for (const [ruleName, rules] of [
        ['none', undefined],
        ['sample', ruleSet(SAMPLE_RULES)],
      ] as const) {
        for (const mode of ['ask', 'auto', 'full'] as const) {
          const count = (counts[`${ruleName} ${mode}`] = { rows: 0, skipped: 0 });
          for (const { set, items } of sets) {
            for (const item of items) {
              const result = await shadowItem(item, mode, rules);
              if (!result) {
                count.skipped += 1;
                continue;
              }
              count.rows += 1;
              if (!isDeepStrictEqual(result.reported, result.readBack)) unequal.push(`${item.id} ${ruleName} ${mode}`);
              // The same call with what the scan could not read held per sub-command (design section 12).
              const placed = await shadowItem(item, mode, rules, true);
              rows.push({
                id: item.id,
                set,
                category: item.category,
                label: item.ask,
                rules: ruleName,
                mode,
                legacy: result.legacy,
                next: result.next.verdict,
                difference: shadowDifference(result),
                native: result.native.verdict,
                nativeAgrees: result.native.verdict === result.next.verdict,
                asked: askedParts(result.next).map(({ kind, step, effect }) => ({ kind, step, effect })),
                reasonCodes: result.reasonCodes,
                placed: placed && {
                  verdict: placed.next.verdict,
                  difference: shadowDifference(placed),
                  asked: askedParts(placed.next).map(({ kind, step, effect }) => ({ kind, step, effect })),
                },
              });
            }
          }
        }
      }
      await writeFile(SHADOW_OUT as string, JSON.stringify(rows, null, 1));
      // 300 items per group: 8 are modeled rather than run, and for 2 shadowCall returns null (neither order decides them).
      // Update these when the labelled sets change.
      const expected = { rows: 290, skipped: 10 };
      expect(counts).toEqual(
        Object.fromEntries(
          ['none', 'sample'].flatMap(rules => ['ask', 'auto', 'full'].map(mode => [`${rules} ${mode}`, expected]))
        )
      );
      // Tools report the same effects the codes and flags read back to, on every row.
      expect(unequal).toEqual([]);
    },
    900_000
  );
});
