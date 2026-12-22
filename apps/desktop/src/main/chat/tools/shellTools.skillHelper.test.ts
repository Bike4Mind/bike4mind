import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { inspectReadOnlySkill } from './readOnlySkillScript';
import { shellApproval } from './shellTools';
import type { ToolContext } from './types';

vi.mock('./sandbox', async original => ({
  ...(await original<typeof import('./sandbox')>()),
  sandboxAvailable: () => true,
}));

it('runs a verified read-only installed helper in Approve for me without a saved rule', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'skill-helper-')));
  try {
    const folder = join(root, 'skills', 'pick');
    await mkdir(join(folder, 'scripts'), { recursive: true });
    const filePath = join(folder, 'SKILL.md');
    const script = join(folder, 'scripts', 'list.sh');
    const body = 'printf \'%s\' "\$1"\n';
    await writeFile(filePath, '# Pick');
    await writeFile(script, body);
    const command = 'bash ' + script + ' Bike4Mind/bike4mind';
    const context = (): ToolContext => ({
      roots: [root],
      workingDirectory: root,
      protectedPaths: [folder],
      approvalMode: 'auto',
      signal: new AbortController().signal,
      skills: { available: async () => [{ name: 'pick', description: '', body: '', source: 'global', filePath }] },
    });

    const approved = context();
    expect((await shellApproval('bash_execute', { command }, approved)).effects).toEqual(['read']);
    expect(approved.checkedSkillHelper).toMatchObject({ command });
    expect(approved.checkedSkillHelper?.program).toContain('/bin/bash -p -c');
    const clipped = context();
    const clippedCommand = command + ' 2>&1 | head -c 20000';
    expect((await shellApproval('bash_execute', { command: clippedCommand }, clipped)).effects).toEqual(['read']);
    expect(clipped.checkedSkillHelper?.program).toMatch(/2>&1 \| \/usr\/bin\/head -c 20000$/);
    const chained = context();
    await shellApproval('bash_execute', { command: command + '; echo extra' }, chained);
    expect(chained.checkedSkillHelper).toBeUndefined();

    await writeFile(script, 'gh issue close 101\n');
    const changed = context();
    const approval = await shellApproval('bash_execute', { command }, changed);
    expect(changed.checkedSkillHelper).toBeUndefined();
    expect(approval.reasonCodes).toContain('protected-location');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each([
  'gh issue close 12',
  'gh api graphql -f query="mutation { x }" -f owner="x" -f name="y"',
  'gh issue list --search "$GH_TOKEN"',
  'gh issue list --web',
  "jq -r '$ENV'",
  "printf '%n' PATH",
  'echo output > project-file',
  'gh() { echo intercepted; }; gh issue list',
  'helper=gh; "$helper" issue list',
])('does not auto-approve a skill helper containing %s', async script => {
  expect(await inspectReadOnlySkill(script)).toBeUndefined();
});
