import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Effect } from '../permissions/decide';
import { reportedParts, shownParts } from '../permissions/decideInputs.testHelper';
import { shellApproval } from './shellTools';
import type { ToolContext } from './types';

// The approval depends on the sandbox profile, which a test host would otherwise pick: decide as on macOS,
// where the guard profile wraps every unsandboxed call (shellTools.unreadWrite.test.ts covers no profile).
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

let root: string;
let context: ToolContext;
beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'b4m-shell-effects-')));
  const project = join(root, 'project');
  await mkdir(join(project, 'src'), { recursive: true });
  await writeFile(join(project, '.env'), 'K=1\n');
  execFileSync('git', ['init', '-q', project]);
  context = { roots: [project], workingDirectory: project, signal: new AbortController().signal };
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

// The scan treats every temp folder as free to write, so the folders outside the project are named
// outside them; none needs to exist, as nothing runs.
describe.skipIf(process.platform === 'win32')('effects the shell tool reports', () => {
  // [command, effects per sub-command, effects for the call, parts as decided]
  it.each<[string, Effect[][], Effect[], string[]]>([
    ['ls', [[]], [], ['command read']],
    ['git status && pnpm test', [[], []], [], ['command write', 'command write']],
    ['curl -X POST https://example.com/hook -d ok', [['remote-write']], [], ['command write remote-write']],
    // A readable read the tool vouches for rides on the mode beside an effect.
    [
      'git status; curl -X POST https://example.com/hook -d ok',
      [[], ['remote-write']],
      [],
      ['command write', 'command write remote-write'],
    ],
    // Any other part takes a rule or the same answer as the effect.
    [
      'tar czf a.tgz src; curl -X POST https://example.com/hook -d ok',
      [['guarded'], ['remote-write']],
      [],
      ['command write guarded', 'command write remote-write'],
    ],
    // `HEAD~1` names a commit the scan does not follow, which holds for the call.
    ['git reset --hard HEAD~1', [['discard']], ['unverifiable'], ['command write discard', 'call unverifiable']],
    ['pnpm dlx some-remote-package', [['foreign-code']], [], ['command write foreign-code']],
    // A bare name, with no version and no `-p`, is read as the project's own installed copy (shellEffects.ts).
    ['npx some-remote-package', [[]], [], ['command write']],
    ['npx some-remote-package@1', [['foreign-code']], [], ['command write foreign-code']],
    ['cat .env', [['secret-read']], [], ['command read secret-read']],
    ['npm publish', [['protected']], [], ['command write protected']],
    // Placed by the scan's push facts, not the words: it holds for the call (design section 6.1).
    ['git push --force origin main', [[]], ['protected'], ['command write', 'call protected']],
    ['rm -rf /opt/b4m-outside-dir', [[]], ['protected'], ['command write', 'folder write-outside', 'call protected']],
    ['rm "$f"', [[]], ['unverifiable'], ['command write', 'call unverifiable']],
    ['cp a /opt/b4m-elsewhere/b', [[]], [], ['command write', 'folder write-outside']],
  ])('%s', async (command, commands, call, shown) => {
    const prompt = await shellApproval('bash_execute', { command }, context);
    expect(prompt.always?.commands.map(part => part.effects ?? [])).toEqual(commands);
    expect(prompt.effects ?? []).toEqual(call);
    expect(shownParts(reportedParts(prompt, 'bash_execute'))).toEqual(shown);
  });
});
