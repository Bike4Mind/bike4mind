import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setLinkedFolder } from './linkedFolder';
import { PROJECT_GROUNDING_RULE, buildProjectKit, loadProjectKit } from './projectKit';
import { clearProjectScanCache } from './projectScan';

const ID = 'b'.repeat(24);
const cleanup: string[] = [];
afterEach(async () => {
  setLinkedFolder(ID, null);
  clearProjectScanCache();
  await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

describe('project kit', () => {
  it('lists what the scan found and the grounding rule', () => {
    const kit = buildProjectKit({
      folder: '/p',
      name: 'Trailmap',
      tagline: 'Hikes, planned together.',
      copy: ['Find your "next" trail'],
      colors: ['#22aa77'],
      fontFamily: 'Inter',
    });
    expect(kit).toContain('- Name: Trailmap');
    expect(kit).toContain(`- Copy to quote verbatim: "Find your 'next' trail"`);
    expect(kit).toContain('- Colours: #22aa77');
    expect(kit).toContain('- Font: Inter');
    expect(kit).not.toContain('/p');
    expect(kit.endsWith(PROJECT_GROUNDING_RULE)).toBe(true);
  });

  it('stays compact', () => {
    const kit = buildProjectKit({ folder: '/p', summary: 'x'.repeat(5000), copy: [], colors: [] });
    expect(kit.length).toBeLessThanOrEqual(2000);
  });

  it('is absent for a production with no linked folder', async () => {
    expect(await loadProjectKit(ID, () => undefined)).toBeUndefined();
  });

  it('reads the linked folder', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'project-kit-')));
    cleanup.push(root);
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'trailmap', description: 'Plan hikes.' }));
    setLinkedFolder(ID, root);
    expect(await loadProjectKit(ID, () => undefined)).toContain('- Name: trailmap');
  });

  it('warns and directs without the kit when the folder is gone', async () => {
    setLinkedFolder(ID, join(tmpdir(), 'project-kit-missing-folder'));
    const warn = vi.fn();
    expect(await loadProjectKit(ID, warn)).toBeUndefined();
    expect(warn).toHaveBeenCalled();
  });
});
