import { chmod, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { RUN_INTERVAL_MS } from './caps';
import { LEDGER_DRAFTS_KEPT, MarketingStore, marketingStatePath, productIdFor } from './MarketingStore';

const PRODUCT = 'abcdef012345';
const APPROVAL = {
  hash: 'f'.repeat(64),
  commands: { start: 'pnpm dev', seed: 'pnpm seed:demo', toolchain: ['git fetch origin main'] },
  approvedAt: '2026-12-04T09:00:00.000Z',
};

async function stateFile(): Promise<string> {
  return marketingStatePath(await mkdtemp(join(tmpdir(), 'b4m-marketing-store-')));
}

async function storeWithProduct(file?: string): Promise<{ store: MarketingStore; file: string }> {
  const path = file ?? (await stateFile());
  const store = new MarketingStore(path);
  await store.load();
  await store.setProduct(PRODUCT, { root: '/repos/acme-notes', enabled: true });
  return { store, file: path };
}

describe('MarketingStore', () => {
  it('reports a failed write until a later write succeeds', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const folder = join(await mkdtemp(join(tmpdir(), 'b4m-marketing-store-')), 'locked');
    await mkdir(folder);
    const store = new MarketingStore(marketingStatePath(folder));
    await store.load();
    await chmod(folder, 0o500);
    try {
      await store.setExperiment(true);
      expect(store.lastWriteFailed()).toBe(true);
    } finally {
      await chmod(folder, 0o700);
    }

    await store.retryPersist();

    expect(store.lastWriteFailed()).toBe(false);
    expect(JSON.parse(await readFile(marketingStatePath(folder), 'utf8')).experimentEnabled).toBe(true);
    vi.restoreAllMocks();
  });

  it('starts with the experiment off', async () => {
    const store = new MarketingStore(await stateFile());

    expect(await store.load()).toEqual({ experimentEnabled: false, products: {} });
  });

  it('survives a corrupt state file by falling back to defaults', async () => {
    const file = await stateFile();
    await writeFile(file, '{ not json');

    expect(await new MarketingStore(file).load()).toEqual({ experimentEnabled: false, products: {} });
  });

  it('drops a malformed product without losing the others', async () => {
    const file = await stateFile();
    await writeFile(
      file,
      JSON.stringify({
        experimentEnabled: true,
        products: {
          [PRODUCT]: { root: '/repos/acme-notes', enabled: true, ledger: { drafts: [], consecutiveFailures: 0 } },
          'not-an-id': { root: '/repos/other', enabled: true, ledger: { drafts: [], consecutiveFailures: 0 } },
          '000000000000': { root: 42 },
        },
      })
    );

    const state = await new MarketingStore(file).load();

    expect(state.experimentEnabled).toBe(true);
    expect(Object.keys(state.products)).toEqual([PRODUCT]);
  });

  it('keeps its state outside the shareable marketing folder', () => {
    const userData = join(tmpdir(), 'user-data');
    const path = marketingStatePath(userData);

    expect(path).toBe(join(userData, 'marketing-state.json'));
    expect(relative(join(userData, 'marketing'), path).startsWith(`..${sep}`)).toBe(true);
  });

  it('persists the experiment switch and product approval across a restart', async () => {
    const { store, file } = await storeWithProduct();
    await store.setExperiment(true);
    await store.setProduct(PRODUCT, { approved: APPROVAL });

    const reloaded = await new MarketingStore(file).load();

    expect(reloaded.experimentEnabled).toBe(true);
    expect(reloaded.products[PRODUCT]).toMatchObject({ root: '/repos/acme-notes', enabled: true, approved: APPROVAL });
    expect(JSON.parse(await readFile(file, 'utf8')).experimentEnabled).toBe(true);
  });

  it('clears an approval with null and refuses a new product without a root', async () => {
    const { store } = await storeWithProduct();
    await store.setProduct(PRODUCT, { approved: APPROVAL });

    expect((await store.setProduct(PRODUCT, { approved: null })).products[PRODUCT]?.approved).toBeUndefined();
    await expect(store.setProduct('111111111111', { enabled: true })).rejects.toThrow(/root/);
  });

  it('starts a new product disabled, unapproved and with an empty ledger', async () => {
    const store = new MarketingStore(await stateFile());
    await store.load();

    const state = await store.setProduct(PRODUCT, { root: '/repos/acme-notes' });

    expect(state.products[PRODUCT]).toEqual({
      root: '/repos/acme-notes',
      enabled: false,
      ledger: { drafts: [], consecutiveFailures: 0 },
    });
  });

  it('sets lastAutomaticRunAt only for an automatic run', async () => {
    const { store } = await storeWithProduct();

    await store.recordRun(PRODUCT, { kind: 'skipped', trigger: 'manual', at: '2026-12-04T09:00:00.000Z' });
    expect(store.current().products[PRODUCT]?.ledger.lastAutomaticRunAt).toBeUndefined();

    await store.recordRun(PRODUCT, { kind: 'skipped', trigger: 'automatic', at: '2026-12-04T10:00:00.000Z' });
    expect(store.current().products[PRODUCT]?.ledger.lastAutomaticRunAt).toBe('2026-12-04T10:00:00.000Z');

    await store.recordRun(PRODUCT, { kind: 'failed', trigger: 'manual', at: '2026-12-04T11:00:00.000Z' });
    expect(store.current().products[PRODUCT]?.ledger.lastAutomaticRunAt).toBe('2026-12-04T10:00:00.000Z');
  });

  it('backs off on failure, keeps the cursor, and resets on success', async () => {
    const { store } = await storeWithProduct();
    await store.recordRun(PRODUCT, {
      kind: 'saved',
      trigger: 'automatic',
      at: '2026-12-04T08:00:00.000Z',
      cursorSha: 'aaa',
    });

    await store.recordRun(PRODUCT, {
      kind: 'failed',
      trigger: 'automatic',
      at: '2026-12-04T12:00:00.000Z',
      message: 'boom',
    });
    await store.recordRun(PRODUCT, { kind: 'failed', trigger: 'automatic', at: '2026-12-04T16:00:00.000Z' });
    const failing = store.current().products[PRODUCT];

    expect(failing?.ledger).toMatchObject({ consecutiveFailures: 2, cursorSha: 'aaa' });
    expect(failing?.ledger.backoffUntil).toBe(
      new Date(Date.parse('2026-12-04T16:00:00.000Z') + 2 * RUN_INTERVAL_MS).toISOString()
    );
    expect(failing?.lastRun).toEqual({ at: '2026-12-04T16:00:00.000Z', outcome: 'failed' });

    await store.recordRun(PRODUCT, {
      kind: 'saved',
      trigger: 'manual',
      at: '2026-12-05T09:00:00.000Z',
      cursorSha: 'bbb',
    });
    const recovered = store.current().products[PRODUCT]?.ledger;

    expect(recovered).toMatchObject({ consecutiveFailures: 0, cursorSha: 'bbb' });
    expect(recovered?.backoffUntil).toBeUndefined();
  });

  it('keeps the cursor on a skipped run that names none', async () => {
    const { store } = await storeWithProduct();
    await store.recordRun(PRODUCT, {
      kind: 'saved',
      trigger: 'automatic',
      at: '2026-12-04T08:00:00.000Z',
      cursorSha: 'aaa',
    });

    await store.recordRun(PRODUCT, { kind: 'skipped', trigger: 'automatic', at: '2026-12-04T12:00:00.000Z' });

    expect(store.current().products[PRODUCT]?.ledger.cursorSha).toBe('aaa');
  });

  it('appends drafts with feature and commit, keeping the most recent ones', async () => {
    const file = await stateFile();
    const draftAt = (index: number) => ({
      productionId: `production-${index}`,
      angle: 'launch_clip' as const,
      savedAt: new Date(Date.UTC(2026, 11, 4, 0, index)).toISOString(),
      chainDepth: 0,
    });
    await writeFile(
      file,
      JSON.stringify({
        experimentEnabled: true,
        products: {
          [PRODUCT]: {
            root: '/repos/acme-notes',
            enabled: true,
            ledger: {
              drafts: Array.from({ length: LEDGER_DRAFTS_KEPT }, (_, index) => draftAt(index)),
              consecutiveFailures: 0,
            },
          },
        },
      })
    );
    const store = new MarketingStore(file);
    await store.load();

    await store.appendDraft(PRODUCT, { ...draftAt(LEDGER_DRAFTS_KEPT), feature: 'Quick capture', commitSha: 'abc123' });
    const drafts = store.current().products[PRODUCT]?.ledger.drafts ?? [];

    expect(drafts).toHaveLength(LEDGER_DRAFTS_KEPT);
    expect(drafts[0]?.productionId).toBe('production-1');
    expect(drafts.at(-1)).toMatchObject({
      productionId: `production-${LEDGER_DRAFTS_KEPT}`,
      feature: 'Quick capture',
      commitSha: 'abc123',
    });
  });

  it('refuses a draft or run with an unparseable timestamp rather than dropping the product', async () => {
    const { store } = await storeWithProduct();

    await expect(
      store.appendDraft(PRODUCT, { productionId: 'p', angle: 'launch_clip', savedAt: 'yesterday', chainDepth: 0 })
    ).rejects.toThrow();
    await expect(store.recordRun(PRODUCT, { kind: 'skipped', trigger: 'manual', at: 'later' })).rejects.toThrow();
    expect(store.current().products[PRODUCT]).toBeDefined();
  });

  it('refuses to record against an unknown product', async () => {
    const store = new MarketingStore(await stateFile());
    await store.load();

    await expect(
      store.recordRun(PRODUCT, { kind: 'skipped', trigger: 'manual', at: '2026-12-04T09:00:00.000Z' })
    ).rejects.toThrow(/Unknown marketing product/);
  });
});

describe('productIdFor', () => {
  it('is the first 12 hex characters of a sha256 of the root', () => {
    expect(productIdFor('/repos/acme-notes')).toMatch(/^[a-f0-9]{12}$/);
    expect(productIdFor('/repos/acme-notes')).toBe(productIdFor('/repos/acme-notes'));
    expect(productIdFor('/repos/acme-notes')).not.toBe(productIdFor('/repos/acme-notes-2'));
  });
});
