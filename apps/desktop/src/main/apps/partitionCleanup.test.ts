import { mkdir, mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { privateFile } from '../privateFile';
import { PartitionCleanup } from './partitionCleanup';
import { appSlot } from './appSlot';
import { appId } from './__tests__/support';

const TAG = '0123456789abcdef';
const ONE = appSlot(TAG, appId('app-one'));
const TWO = appSlot(TAG, appId('app-two'));
const ONE_ELSEWHERE = appSlot('fedcba9876543210', appId('app-one'));

async function userData(): Promise<{ root: string; partitions: string; listFile: string }> {
  const root = await mkdtemp(join(tmpdir(), 'app-partitions-'));
  const partitions = join(root, 'Partitions');
  for (const name of [ONE.key, TWO.key, ONE_ELSEWHERE.key, 'other']) {
    await mkdir(join(partitions, name, 'Local Storage'), { recursive: true });
    await writeFile(join(partitions, name, 'Local Storage', 'data'), name);
  }
  return { root, partitions, listFile: join(root, 'pending.json') };
}

describe('PartitionCleanup', () => {
  it("deletes only a scheduled app's partition, and only at the next start", async () => {
    const { partitions, listFile } = await userData();
    await new PartitionCleanup(privateFile(listFile), partitions).schedule(ONE);
    expect(await readdir(partitions)).toContain(ONE.key);

    const deleted = await new PartitionCleanup(privateFile(listFile), partitions).runPending();

    expect(deleted).toEqual([ONE.key]);
    // The same app id installed by another account or environment keeps its data.
    expect((await readdir(partitions)).sort()).toEqual([ONE_ELSEWHERE.key, TWO.key, 'other'].sort());
    // Done once: a further start has nothing left to delete.
    expect(await new PartitionCleanup(privateFile(listFile), partitions).runPending()).toEqual([]);
  });

  it('keeps a partition whose app came back into use before the restart', async () => {
    const { partitions, listFile } = await userData();
    const cleanup = new PartitionCleanup(privateFile(listFile), partitions);
    await cleanup.schedule(ONE);
    await cleanup.cancel(ONE);

    expect(await new PartitionCleanup(privateFile(listFile), partitions).runPending()).toEqual([]);
    expect(await readdir(partitions)).toContain(ONE.key);
  });

  it('ignores a list entry that is not a slot key rather than deleting an arbitrary path', async () => {
    const { partitions, listFile } = await userData();
    await writeFile(listFile, JSON.stringify(['../other', 'other', TWO.key, `app-${TAG}-../other`]));

    await new PartitionCleanup(privateFile(listFile), partitions).runPending();

    expect((await readdir(partitions)).sort()).toEqual([ONE.key, ONE_ELSEWHERE.key, 'other'].sort());
  });
});
