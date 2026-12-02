import { mkdir, mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { privateFile } from '../privateFile';
import { PartitionCleanup } from './partitionCleanup';
import { appId } from './__tests__/support';

async function userData(): Promise<{ root: string; partitions: string; listFile: string }> {
  const root = await mkdtemp(join(tmpdir(), 'app-partitions-'));
  const partitions = join(root, 'Partitions');
  for (const name of ['app-app-one', 'app-app-two', 'other']) {
    await mkdir(join(partitions, name, 'Local Storage'), { recursive: true });
    await writeFile(join(partitions, name, 'Local Storage', 'data'), name);
  }
  return { root, partitions, listFile: join(root, 'pending.json') };
}

describe('PartitionCleanup', () => {
  it("deletes only a scheduled app's partition, and only at the next start", async () => {
    const { partitions, listFile } = await userData();
    await new PartitionCleanup(privateFile(listFile), partitions).schedule(appId('app-one'));
    expect(await readdir(partitions)).toContain('app-app-one');

    const deleted = await new PartitionCleanup(privateFile(listFile), partitions).runPending();

    expect(deleted).toEqual(['app-one']);
    expect((await readdir(partitions)).sort()).toEqual(['app-app-two', 'other']);
    // Done once: a further start has nothing left to delete.
    expect(await new PartitionCleanup(privateFile(listFile), partitions).runPending()).toEqual([]);
  });

  it('keeps a partition whose app came back into use before the restart', async () => {
    const { partitions, listFile } = await userData();
    const cleanup = new PartitionCleanup(privateFile(listFile), partitions);
    await cleanup.schedule(appId('app-one'));
    await cleanup.cancel(appId('app-one'));

    expect(await new PartitionCleanup(privateFile(listFile), partitions).runPending()).toEqual([]);
    expect(await readdir(partitions)).toContain('app-app-one');
  });

  it('ignores a list entry that is not an app id rather than deleting an arbitrary path', async () => {
    const { partitions, listFile } = await userData();
    await writeFile(listFile, JSON.stringify(['../other', 'app-two']));

    await new PartitionCleanup(privateFile(listFile), partitions).runPending();

    expect((await readdir(partitions)).sort()).toEqual(['app-app-one', 'other']);
  });
});
