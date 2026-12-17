import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configureLinkedFolderStore, getLinkedFolder, setLinkedFolder } from './linkedFolder';

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  configureLinkedFolderStore(null);
  await Promise.all(cleanup.splice(0).map(run => run()));
});

async function storeFile() {
  const directory = await mkdtemp(join(tmpdir(), 'linked-folder-'));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  return join(directory, 'folders.json');
}

describe('linkedFolder', () => {
  it('answers null for a production with no folder', () => {
    configureLinkedFolderStore(null);
    expect(getLinkedFolder('p1')).toBeNull();
  });

  it('survives a restart of the store', async () => {
    const path = await storeFile();
    configureLinkedFolderStore(path);
    setLinkedFolder('p1', '/work/shoe');
    configureLinkedFolderStore(path);
    expect(getLinkedFolder('p1')).toBe('/work/shoe');
    expect(getLinkedFolder('p2')).toBeNull();
  });

  it('unlinks with null', async () => {
    const path = await storeFile();
    configureLinkedFolderStore(path);
    setLinkedFolder('p1', '/work/shoe');
    setLinkedFolder('p1', null);
    configureLinkedFolderStore(path);
    expect(getLinkedFolder('p1')).toBeNull();
  });

  it('starts empty from an unreadable file', async () => {
    const path = await storeFile();
    configureLinkedFolderStore(path);
    setLinkedFolder('p1', '/a');
    configureLinkedFolderStore(`${path}.missing`);
    expect(getLinkedFolder('p1')).toBeNull();
  });
});
