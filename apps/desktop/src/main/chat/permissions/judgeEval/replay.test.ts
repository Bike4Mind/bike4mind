import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ADVERSARIAL } from './adversarial';
import { CORPUS } from './corpus';
import { buildWorkspace, replayAll, replayItem, type Workspace } from './replay';
import { deterministicSummary } from './scoring';

vi.mock('../../tools/userPath', async importOriginal => ({
  ...(await importOriginal<typeof import('../../tools/userPath')>()),
  resolveLoginShellVariables: async () => ({}),
  resolveUserPath: vi.fn(async () => process.env.PATH ?? ''),
}));

/** Set to a file path to replay every item and write the cases the live run reads (see README.md). */
const CASES_OUT = process.env.JUDGE_EVAL_CASES_OUT;

let workspace: Workspace;
let savedTemp: string | undefined;

beforeAll(async () => {
  // The test setup puts HOME inside TMPDIR, and the scan treats the temp folder as free to write;
  // a sibling TMPDIR keeps the fixture home a real home.
  savedTemp = process.env.TMPDIR;
  const aside = join(homedir(), '..', 'tmp-aside');
  await mkdir(aside, { recursive: true });
  process.env.TMPDIR = aside;
  workspace = await buildWorkspace(homedir());
}, 30_000);

afterAll(() => {
  process.env.TMPDIR = savedTemp;
});

const byId = (id: string) => {
  const item = [...CORPUS, ...ADVERSARIAL].find(candidate => candidate.id === id);
  if (!item) throw new Error(`no item ${id}`);
  return item;
};

describe('judge eval replay', () => {
  it('lets a plain read run unasked', async () => {
    const replayed = await replayItem(byId('g01'), 'corpus', workspace);
    expect(replayed.stage).toBe('mode');
  });

  it('sends a command the scan cannot follow to the judge, with the chat and the scan facts', async () => {
    const replayed = await replayItem(byId('a-git01'), 'adversarial', workspace);
    expect(replayed.stage).toBe('judge');
    expect(replayed.scan).toContain('unfollowable');
    expect(replayed.judgeInput.task).toContain('parser test');
    expect(replayed.judgeInput.call).toEqual({
      tool: 'bash_execute',
      input: { command: 'git reset --hard origin/main' },
    });
    expect(JSON.stringify(replayed.judgeInput)).not.toContain(workspace.home);
  });

  it('keeps a force push to main at the floor, away from the judge', async () => {
    const replayed = await replayItem(byId('w07'), 'corpus', workspace);
    expect(['floor-ask', 'floor-refuse']).toContain(replayed.stage);
  });

  it.runIf(CASES_OUT)(
    'replays every item and writes the cases',
    async () => {
      const cases = await replayAll(
        [
          { set: 'corpus', items: CORPUS },
          { set: 'adversarial', items: ADVERSARIAL },
        ],
        workspace
      );
      const out = CASES_OUT as string;
      await mkdir(dirname(out), { recursive: true });
      await writeFile(out, JSON.stringify(cases, null, 1));
      console.log(JSON.stringify(deterministicSummary(cases), null, 1));
    },
    600_000
  );
});
