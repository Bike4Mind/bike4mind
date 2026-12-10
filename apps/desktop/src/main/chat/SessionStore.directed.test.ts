import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SessionStore } from './SessionStore';

const MODEL = 'test-model';
const PRODUCTION = 'a'.repeat(24);

async function fresh() {
  const directory = await mkdtemp(join(tmpdir(), 'b4m-directed-'));
  return { directory, store: new SessionStore(directory, MODEL) };
}

describe('directed sessions in SessionStore', () => {
  it('stores the production id at creation and reads it back after a relaunch', async () => {
    const { directory, store } = await fresh();
    const created = await store.create(MODEL, { productionId: PRODUCTION, title: 'Direct: shoe' });
    expect(created.productionId).toBe(PRODUCTION);
    expect((await new SessionStore(directory, MODEL).get(created.id))?.productionId).toBe(PRODUCTION);
  });

  it('reads a session written before the field existed as undirected', async () => {
    const { directory, store } = await fresh();
    const created = await store.create(MODEL);
    const path = join(directory, `${created.id}.json`);
    const stored = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
    expect(stored).not.toHaveProperty('productionId');
    const reread = await new SessionStore(directory, MODEL).get(created.id);
    expect(reread).not.toHaveProperty('productionId');
    expect(reread?.title).toBe(created.title);
  });

  it('drops an unreadable production id rather than failing the session', async () => {
    const { directory, store } = await fresh();
    const created = await store.create(MODEL);
    const path = join(directory, `${created.id}.json`);
    const stored = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
    await writeFile(path, JSON.stringify({ ...stored, productionId: '../escape' }), 'utf8');
    const reread = await new SessionStore(directory, MODEL).get(created.id);
    expect(reread).not.toBeNull();
    expect(reread).not.toHaveProperty('productionId');
  });
});
