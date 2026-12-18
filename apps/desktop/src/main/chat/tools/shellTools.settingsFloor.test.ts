import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { shellApproval } from './shellTools';
import type { ToolContext } from './types';

vi.mock('./userPath', async importOriginal => ({
  ...(await importOriginal<typeof import('./userPath')>()),
  resolveLoginShellVariables: async () => ({}),
  resolveUserPath: vi.fn(async () => process.env.PATH ?? ''),
}));

let root: string;
let context: ToolContext;
beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'b4m-settings-floor-')));
  await mkdir(join(root, 'src'));
  await writeFile(join(root, 'src', 'ChatService.claude.test.ts'), 'export {};\n');
  execFileSync('git', ['init', '-q', root]);
  context = { roots: [root], workingDirectory: root, signal: new AbortController().signal };
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

const floorCodes = async (command: string): Promise<readonly string[]> => {
  const prompt = await shellApproval('bash_execute', { command }, context);
  return prompt.reasonCodes ?? [];
};

// `$RUN` keeps every command below one the scan cannot follow, the only case this floor reason covers.
describe('settings-write floor on a command the scan cannot follow', () => {
  it.each([
    ['T="src/ChatService.claude.test.ts"; $RUN vitest run "$T" > out.log'],
    ["T='src/ChatService.claude.test.ts src/Other.test.ts'; $RUN vitest run $T > out.log"],
    ['T=src/ChatService.claude.test.ts; $RUN vitest run ${T} > out.log'],
    ['$RUN vitest run src/ChatService.claude.test.ts > out.log'],
    ['T="src/foo.test.ts"; $RUN > "$T"'],
    ['grep -c it src/ChatService.claude.test.ts > count.log; $RUN'],
  ])('allows a file whose name only contains .claude: %s', async command => {
    const codes = await floorCodes(command);
    expect(codes).toContain('unfollowable');
    expect(codes).not.toContain('settings-write-unfollowable');
  });

  it.each([
    ['T=".claude/settings.json"; $RUN > "$T"'],
    ["T='.claude/settings.local.json'; $RUN > $T"],
    ['T=.claude/settings.json; $RUN > ${T}'],
    ['T="$HOME/.claude/settings.json"; $RUN > "$T"'],
    ['T=~/.claude; $RUN > "$T/settings.json"'],
    ['T=src/"".claude/x; $RUN > "$T"'],
    ['T=src/\'.claude\'/x; $RUN > "$T"'],
    ['T=src/\\.claude/x; $RUN > "$T"'],
    ['$RUN > .claude/settings.json'],
    ['$RUN --config=.claude/settings.json > out.log'],
    ['$RUN > permission-rules.json'],
    ['$RUN -o.claude/settings.json'],
    ['$RUN -C.claude > out.log'],
    ['$RUN -""o.claude/settings.json'],
    ['$RUN \\-o.claude/settings.json'],
    ['$RUN -Wl,-o.claude/settings.json'],
    ['$RUN {-o.claude/settings.json,}'],
    ['T=src/ChatService.claude.test.ts; $RUN vitest run "$T" > .claude/settings.json'],
  ])('holds a resolved settings location: %s', async command => {
    expect(await floorCodes(command)).toContain('settings-write-unfollowable');
  });

  // Upper case names the folder only where volumes ignore case.
  it.skipIf(process.platform === 'linux').each([['T=./.CLAUDE/settings.json; $RUN > "$T"']])(
    'holds a resolved settings location in another case: %s',
    async command => {
      expect(await floorCodes(command)).toContain('settings-write-unfollowable');
    }
  );

  it.each([
    // The variable's value comes from the environment or a substitution, so it may end in `/`.
    ['$RUN > "$D".claude/settings.json'],
    ['$RUN > ${D}.claude/settings.json'],
    ['$RUN > $D.claude/settings.json'],
    ['D=$(pwd)/; $RUN > $D.claude/settings.json'],
    ['for D in a/ b/; do $RUN > $D.claude/settings.json; done'],
    ['$RUN > $1.claude/settings.json'],
    ['$RUN > $(pwd)/.claude/settings.json'],
    ['$RUN > `pwd`.claude/settings.json'],
    ['$RUN > *.claude/settings.json'],
    ['$RUN > {a,}.claude/settings.json'],
  ])('holds a target it cannot resolve: %s', async command => {
    expect(await floorCodes(command)).toContain('settings-write-unfollowable');
  });
});
