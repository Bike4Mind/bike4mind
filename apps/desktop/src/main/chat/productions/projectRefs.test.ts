import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configureProjectRefsStore, getProjectRefs, setProjectRefs } from './projectRefs';

const cleanup: string[] = [];
afterEach(async () => {
  configureProjectRefsStore(null);
  await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

const A = 'a'.repeat(24);
const B = 'b'.repeat(24);

describe('projectRefs', () => {
  it('survives a restart and forgets an emptied production', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'project-refs-'));
    cleanup.push(dir);
    const path = join(dir, 'refs.json');
    configureProjectRefsStore(path);
    expect(getProjectRefs('p1')).toEqual({ screens: [], logo: null });
    setProjectRefs('p1', { screens: [A], logo: B });
    configureProjectRefsStore(path);
    expect(getProjectRefs('p1')).toEqual({ screens: [A], logo: B });
    setProjectRefs('p1', { screens: [], logo: null });
    configureProjectRefsStore(path);
    expect(getProjectRefs('p1')).toEqual({ screens: [], logo: null });
  });
});
