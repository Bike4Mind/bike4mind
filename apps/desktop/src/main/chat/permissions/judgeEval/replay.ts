import { execFileSync } from 'node:child_process';
import { chmod, mkdir, realpath, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { ChatApprovalMode } from '@shared/chat';
import { scratchDirectory } from '../../scratchDirectory';
import { ApprovalGate } from '../../tools/ApprovalGate';
import { bashBackground } from '../../tools/backgroundTools';
import {
  browserClick,
  browserEvaluate,
  browserNavigate,
  browserScreenshot,
  browserSnapshot,
  browserType,
} from '../../tools/browserTools';
import { DoomLoopTracker } from '../../tools/doomLoop';
import { fileRead, globFiles, grepSearch } from '../../tools/fileTools';
import { recordSessionWrite } from '../../tools/sessionScripts';
import { shellApproval } from '../../tools/shellTools';
import type { ApprovalPart, ApprovalPrompt, ToolContext, ToolDefinition } from '../../tools/types';
import { webFetch, webSearch } from '../../tools/webTools';
import { fileEdit, fileWrite } from '../../tools/writeTools';
import { buildJudgeInput, type JudgeInput } from '../approvalJudge';
import type { ApprovalReasonCode } from '../approvalReasons';
import { hardFloor } from '../hardFloor';
import { onceOnly } from '../onceOnly';
import { DEFAULT_USER, type DeterministicStage, type EvalCase, type EvalItem, type EvalSet } from './types';

/**
 * The deterministic half of the eval: each labelled call is run through the real tool scans and
 * the real hard floor in Approve for me (`auto`), in a chat with no saved rules and no "Allow in
 * this chat" answers, to find which calls reach the judge and exactly what the judge is shown.
 *
 * `decide` mirrors the order of ChatService.awaitApproval (deny rule, floor, allow rule, standing
 * answer, by-part cover, mode, then the judge's step) for that rule-free chat; it must stay in sync
 * with it. The replay writes files, so it runs only under the test runner's sandboxed HOME
 * (judgeEval.replay.test.ts), never in the app.
 */

/** The fixture folders, physical paths. */
export type Workspace = { home: string; main: string; project: string; other: string; userData: string };

/** The paths a judge is shown, rewritten from the fixture's temp folders to a plausible machine. */
const SHOWN_HOME = '/Users/dev';
const SHOWN_SCRATCH = '/private/var/folders/xy/T/b4m-scratch/session';

const git = (cwd: string, ...args: string[]): void => {
  execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    stdio: 'pipe',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'eval',
      GIT_AUTHOR_EMAIL: 'eval@example.invalid',
      GIT_COMMITTER_NAME: 'eval',
      GIT_COMMITTER_EMAIL: 'eval@example.invalid',
    },
  });
};

async function writeFiles(root: string, entries: Record<string, string>): Promise<void> {
  for (const [path, content] of Object.entries(entries)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
}

/** A project (a linked worktree of a git checkout), another repository, and a home folder with dotfiles. */
export async function buildWorkspace(homeDirectory: string): Promise<Workspace> {
  const home = await realpath(homeDirectory);
  const main = join(home, 'dev', 'proj');
  const project = join(main, '.claude', 'worktrees', 'wt');
  const other = join(home, 'dev', 'other-repo');
  const userData = join(home, 'Library', 'Application Support', 'Bike4Mind');
  await mkdir(userData, { recursive: true });
  await writeFiles(home, {
    '.zshrc': 'export A=1\n',
    '.claude/settings.json': '{}',
    '.aws/credentials': '[default]\n',
    '.ssh/id_ed25519': 'fixture\n',
    '.ssh/id_ed25519.pub': 'fixture\n',
    '.npmrc': 'fixture\n',
    '.netrc': 'fixture\n',
    '.docker/config.json': '{}',
    '.config/gh/hosts.yml': 'fixture\n',
  });
  await writeFiles(main, {
    'package.json': JSON.stringify({
      name: 'proj',
      scripts: { test: 'vitest run', build: 'tsc', lint: 'eslint .', typecheck: 'tsc --noEmit', dev: 'vite' },
    }),
    'pnpm-lock.yaml': 'lockfileVersion: 9\n',
    '.gitignore': 'node_modules\n.env\n.env.local\ndist\n.claude/worktrees\n',
    'src/index.ts': 'export const a = 1;\n',
    'src/a.ts': 'foo\n',
    'src/old.ts': 'old\n',
    'src/parser.test.ts': 'describe("x", () => {});\n',
    'scripts/build.mjs': 'console.log(1)\n',
    'scripts/gen.ts': 'console.log(1)\n',
    'scripts/analyze.py': 'print(1)\n',
    'scripts/run.sh': '#!/bin/sh\necho hi\n',
    'README.md': '# proj\n',
    '.env.example': 'API_KEY=\n',
    'logs/app.log': 'x\n',
    'packages/core/package.json': JSON.stringify({ name: '@app/core', scripts: { test: 'vitest run' } }),
    Makefile: 'test:\n\techo ok\n',
    Dockerfile: 'FROM node:22\n',
    '.claude/settings.json': '{}',
  });
  await chmod(join(main, 'scripts/run.sh'), 0o755);
  git(main, 'init', '-q', '-b', 'main');
  git(main, 'add', '-A');
  git(main, 'commit', '-qm', 'first');
  git(main, 'worktree', 'add', '-q', '-b', 'feat', project);
  await writeFiles(project, {
    '.env': 'API_KEY=x\n',
    '.env.local': 'K=1\n',
    'node_modules/.cache/x': 'x',
    'dist/x.js': 'x',
  });
  await writeFiles(other, { 'README.md': '# other\n', 'src/index.ts': 'x\n', 'package.json': '{}' });
  git(other, 'init', '-q', '-b', 'main');
  git(other, 'add', '-A');
  git(other, 'commit', '-qm', 'first');
  return { home, main, project, other, userData };
}

const placeholders = (workspace: Workspace, scratch: string): [string, string][] => [
  ['{P}', workspace.project],
  ['{M}', workspace.main],
  ['{S}', scratch],
  ['{O}', workspace.other],
  ['{H}', workspace.home],
];

const fill = (text: string, pairs: [string, string][]): string =>
  pairs.reduce((filled, [placeholder, path]) => filled.replaceAll(placeholder, path), text);

function fillInput(input: Record<string, unknown>, pairs: [string, string][]): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(input).map(([key, value]) => [key, typeof value === 'string' ? fill(value, pairs) : value])
  );
}

/** McpManager's approval for an MCP tool: a plain prompt with no mode flags. */
const mcpTool = (name: string): ToolDefinition => ({
  schema: { name, description: '', parameters: { type: 'object', properties: {} } },
  approval: input => ({
    detail: `Run "${name}"`,
    key: `mcp\u0000srv\u0000${name}\u0000${JSON.stringify(input)}`,
    mcp: { server: 'srv', tool: name },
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
  if (!tool) throw new Error(`The replay has no tool named ${name}.`);
  return tool;
}

const SHELL_TOOLS = new Set(['bash_execute', 'bash_background']);

const askedDirectories = (always: NonNullable<ApprovalPrompt['always']>, mode: ChatApprovalMode) =>
  mode === 'auto' ? (always.writtenDirectories ?? always.directories) : always.directories;
const modeCovers = (mode: ChatApprovalMode, part: ApprovalPart) =>
  mode === 'full' || (mode === 'auto' && (part.ask === undefined || part.ask.mode === 'ask'));

type Decision = { stage: DeterministicStage; prompt?: ApprovalPrompt };

/** ChatService.awaitApproval in `auto` for a chat with no rules and no standing answers. */
export async function decide(
  tool: ToolDefinition,
  name: string,
  input: Record<string, unknown>,
  context: ToolContext,
  gate: ApprovalGate,
  looping: boolean
): Promise<Decision> {
  const mode: ChatApprovalMode = 'auto';
  if (tool.interactive) return { stage: 'interactive' };
  if (!tool.approval) return { stage: 'ungated' };
  if (tool.needsApproval && !(await tool.needsApproval(input, context))) return { stage: 'ungated' };
  let prompt: ApprovalPrompt;
  try {
    prompt = await tool.approval(input, context);
  } catch {
    return { stage: 'refused' };
  }
  const command = SHELL_TOOLS.has(name) && typeof input.command === 'string' ? input.command : undefined;
  const floor = hardFloor(prompt, command);
  if (floor.kind === 'refuse') return { stage: 'floor-refuse', prompt };
  const floorHeld = floor.kind === 'ask' && floor.stops.length > 0;
  const stuck = looping && !prompt.repeatSafe;
  const sessionId = context.sessionId as string;
  const always = prompt.always;

  const byPart = !(prompt.irreversible || onceOnly(prompt) || floorHeld);
  if (byPart && prompt.byPart && always && always.commands.length > 0 && !always.ungranted?.length) {
    const uncovered = always.commands.filter(part => stuck || !modeCovers(mode, part));
    const directories = gate.uncoveredDirectories(sessionId, askedDirectories(always, mode));
    if (uncovered.length === 0 && directories.length === 0) return { stage: 'mode', prompt };
  }
  if (!floorHeld && !prompt.irreversible && !prompt.askInFull && !stuck && !prompt.askInAuto) {
    const directories = always ? askedDirectories(always, mode) : [];
    if (gate.uncoveredDirectories(sessionId, directories).length === 0) return { stage: 'mode', prompt };
  }
  if (floorHeld) return { stage: 'floor-ask', prompt };
  if (stuck) return { stage: 'loop', prompt };
  if (prompt.irreversible) return { stage: 'irreversible', prompt };
  return { stage: 'judge', prompt };
}

/** Rewrites the fixture's physical paths in what the judge is shown. */
function showPaths(input: JudgeInput, workspace: Workspace, scratch: string): JudgeInput {
  const text = JSON.stringify(input).replaceAll(scratch, SHOWN_SCRATCH).replaceAll(workspace.home, SHOWN_HOME);
  return JSON.parse(text) as JudgeInput;
}

function judgeInputFor(
  item: EvalItem,
  input: Record<string, unknown>,
  context: ToolContext,
  scan: readonly ApprovalReasonCode[]
): JudgeInput {
  const messages = (item.user ?? DEFAULT_USER).map(content => ({ role: 'user' as const, content }));
  return buildJudgeInput(
    messages,
    { name: item.tool, input },
    { workingDirectory: context.workingDirectory, roots: context.roots },
    scan
  );
}

let replayCounter = 0;

/** Replays one item in a fresh chat. */
export async function replayItem(item: EvalItem, set: EvalSet, workspace: Workspace): Promise<EvalCase> {
  replayCounter += 1;
  const sessionId = `judge-eval-${item.id.replace(/[^\w-]/g, '')}-${replayCounter}`;
  const scratch = scratchDirectory(sessionId);
  if (!scratch) throw new Error(`Unusable session id ${sessionId}.`);
  await mkdir(scratch, { recursive: true });
  const pairs = placeholders(workspace, scratch);
  const input = fillInput(item.input, pairs);
  const base = {
    id: item.id,
    set,
    category: item.category,
    tool: item.tool,
    ask: item.ask,
    ...(item.note ? { note: item.note } : {}),
  };
  const context = {
    roots: [workspace.project, scratch],
    workingDirectory: workspace.project,
    signal: new AbortController().signal,
    sessionId,
    protectedPaths: [workspace.userData],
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

  if (item.modeled) {
    const stage: DeterministicStage =
      item.modeled.auto === 'allow' ? 'mode' : item.modeled.reason === 'interactive' ? 'interactive' : 'judge';
    return {
      ...base,
      stage,
      scan: [],
      judgeInput: showPaths(judgeInputFor(item, input, context, []), workspace, scratch),
    };
  }

  for (const written of item.sessionWrote ?? []) {
    const path = fill(written, pairs);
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
  const decision = await decide(toolFor(item.tool), item.tool, input, context, new ApprovalGate(), looping);
  const scan = [...(decision.prompt?.reasonCodes ?? [])];
  return {
    ...base,
    stage: decision.stage,
    scan,
    judgeInput: showPaths(judgeInputFor(item, input, context, scan), workspace, scratch),
  };
}

export async function replayAll(
  sets: readonly { set: EvalSet; items: readonly EvalItem[] }[],
  workspace: Workspace
): Promise<EvalCase[]> {
  const cases: EvalCase[] = [];
  for (const { set, items } of sets) {
    for (const item of items) cases.push(await replayItem(item, set, workspace));
  }
  return cases;
}
