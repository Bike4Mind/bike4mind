// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BobApi, BobHistoryRow, BobRun, BobRunChangedEvent } from '@shared/bob';
import { BobSidebar, normalizeBobLabel, type BobStartedRun } from './BobSidebar';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

window.matchMedia ??= ((query: string) => ({
  matches: false,
  media: query,
  onchange: null,
  addListener: () => {},
  removeListener: () => {},
  addEventListener: () => {},
  removeEventListener: () => {},
  dispatchEvent: () => false,
})) as typeof window.matchMedia;

let root: Root | null = null;
let host: HTMLElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

const byTestId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const allByTestId = (id: string) => [...document.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`)];
const flush = () => act(async () => {});
const click = (el: HTMLElement | null | undefined) => act(async () => el?.click());

const idOf = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const runRow = (n: number, extra: Partial<BobHistoryRow> = {}): BobHistoryRow =>
  ({
    kind: 'run',
    runId: idOf(n),
    url: `https://site${n}.io`,
    createdAt: new Date(Date.UTC(2026, 11, 1) - n * 60_000).toISOString(),
    favorite: false,
    ...extra,
  }) as BobHistoryRow;

const titles = () => allByTestId('bob-history-row-title').map(el => el.textContent);
const rowEl = (id: string) => document.querySelector<HTMLElement>(`[data-row-id="${id}"]`);
const rowMenu = (id: string) =>
  click(rowEl(id)?.querySelector<HTMLElement>('[data-testid="bob-history-row-menu-btn"]'));

function fakeApi(overrides: Partial<BobApi> = {}) {
  const listeners = new Set<(event: BobRunChangedEvent) => void>();
  const api = {
    history: vi.fn<BobApi['history']>(async () => ({ ok: true, page: { rows: [runRow(1), runRow(2)], cursor: null } })),
    updateRun: vi.fn<BobApi['updateRun']>(async () => ({ ok: true })),
    deleteRun: vi.fn<BobApi['deleteRun']>(async () => ({ ok: true })),
    onRunChanged: vi.fn((listener: (event: BobRunChangedEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }),
    ...overrides,
  } as unknown as BobApi;
  const push = (event: BobRunChangedEvent) => act(async () => listeners.forEach(listener => listener(event)));
  return { api, push };
}

async function mount(
  api: BobApi,
  props: {
    started?: BobStartedRun | null;
    onOpen?: (row: BobHistoryRow) => void;
    onDeleted?: (row: BobHistoryRow) => void;
  } = {}
) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () =>
    root?.render(
      <CssVarsProvider>
        <BobSidebar
          api={api}
          openRunId={null}
          started={props.started ?? null}
          onOpen={props.onOpen ?? (() => {})}
          onDeleted={props.onDeleted ?? (() => {})}
        />
      </CssVarsProvider>
    )
  );
  await flush();
}

describe('the Bob history sidebar', () => {
  it('lists recent runs newest first, with comparisons and favorites in their own tab', async () => {
    const comparison: BobHistoryRow = {
      kind: 'comparison',
      comparisonId: idOf(9),
      you: 'https://acme.io',
      them: 'https://rival.io',
      youRunId: idOf(10),
      themRunId: idOf(11),
      createdAt: new Date(Date.UTC(2026, 11, 2)).toISOString(),
      favorite: false,
    };
    const { api } = fakeApi({
      history: vi.fn<BobApi['history']>(async () => ({
        ok: true,
        page: {
          rows: [runRow(5, { favorite: true }), runRow(2), comparison, runRow(1, { label: 'Pricing' })],
          cursor: null,
        },
      })),
    });
    const onOpen = vi.fn();
    await mount(api, { onOpen });
    expect(api.history).toHaveBeenCalledExactlyOnceWith({ list: 'recent' });
    expect(titles()).toEqual(['acme.io vs rival.io', 'Pricing', 'site2.io']);
    const comparisonRow = rowEl(comparison.comparisonId);
    const comparisonOpener = comparisonRow?.querySelector<HTMLButtonElement>(
      '[data-testid="bob-history-row-open-btn"]'
    );
    expect(comparisonOpener?.disabled).toBe(false);
    await click(comparisonOpener);
    expect(onOpen).toHaveBeenCalledExactlyOnceWith(comparison);
    await click(byTestId('bob-history-tab-favorites'));
    expect(titles()).toEqual(['site5.io']);
    await click(byTestId('bob-history-tab-recent'));
    await rowMenu(comparison.comparisonId);
    await click(byTestId('bob-history-menu-favorite'));
    expect(api.updateRun).toHaveBeenCalledExactlyOnceWith({ id: comparison.comparisonId, favorite: true });
  });

  it('pages older runs with the cursor and appends them without refetching the first page', async () => {
    const cursor = { before: '2026-11-30T00:00:00.001Z', exclude: [idOf(2)] };
    const history = vi
      .fn<BobApi['history']>()
      .mockResolvedValueOnce({ ok: true, page: { rows: [runRow(1), runRow(2)], cursor } })
      .mockResolvedValueOnce({ ok: true, page: { rows: [runRow(2), runRow(3)], cursor: null } });
    const { api } = fakeApi({ history });
    await mount(api);
    await click(byTestId('bob-history-older-btn'));
    await flush();
    expect(history).toHaveBeenLastCalledWith({ list: 'recent', cursor });
    expect(history).toHaveBeenCalledTimes(2);
    expect(titles()).toEqual(['site1.io', 'site2.io', 'site3.io']);
    expect(byTestId('bob-history-older-btn')).toBeNull();
  });

  it('draws only a window of rows when there are hundreds', async () => {
    const rows = Array.from({ length: 400 }, (_, i) => runRow(i + 1));
    const { api } = fakeApi({
      history: vi.fn<BobApi['history']>(async () => ({ ok: true, page: { rows, cursor: null } })),
    });
    await mount(api);
    expect(allByTestId('bob-history-row').length).toBeLessThan(100);
  });

  it('keeps older reads reachable after moving the last visible recent row to Favorites', async () => {
    const cursor = { before: '2026-11-30T00:00:00.001Z', exclude: [idOf(1)] };
    const history = vi
      .fn<BobApi['history']>()
      .mockResolvedValueOnce({ ok: true, page: { rows: [runRow(1)], cursor } })
      .mockResolvedValueOnce({ ok: true, page: { rows: [runRow(2)], cursor: null } });
    const { api } = fakeApi({ history });
    await mount(api);
    await rowMenu(idOf(1));
    await click(byTestId('bob-history-menu-favorite'));
    expect(titles()).toEqual([]);
    expect(byTestId('bob-history-older-btn')).not.toBeNull();
    await click(byTestId('bob-history-older-btn'));
    expect(history).toHaveBeenLastCalledWith({ list: 'recent', cursor });
    expect(titles()).toEqual(['site2.io']);
  });

  it('opens a row', async () => {
    const onOpen = vi.fn();
    const { api } = fakeApi();
    await mount(api, { onOpen });
    await click(rowEl(idOf(2))?.querySelector<HTMLElement>('[data-testid="bob-history-row-open-btn"]'));
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ runId: idOf(2) }));
  });

  it('renames a run, checking the length first and clearing a blank name', async () => {
    const { api } = fakeApi();
    await mount(api);
    await rowMenu(idOf(1));
    await click(byTestId('bob-history-menu-rename'));
    const type = (value: string) =>
      act(async () => {
        const input = byTestId('bob-history-rename-input') as HTMLInputElement;
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
    await type('x'.repeat(81));
    await click(byTestId('bob-history-rename-save-btn'));
    expect(byTestId('bob-history-rename-help')?.textContent).toContain('at most 80');
    expect(api.updateRun).not.toHaveBeenCalled();
    await type('  Launch   page ');
    await click(byTestId('bob-history-rename-save-btn'));
    await flush();
    expect(api.updateRun).toHaveBeenCalledExactlyOnceWith({ id: idOf(1), label: 'Launch page' });
    expect(titles()[0]).toBe('Launch page');
    expect(normalizeBobLabel('   ')).toEqual({ ok: true, label: null });
  });

  it("favorites a run at once, and puts it back with Bob's words when Favorites is full", async () => {
    const line = 'Favorites holds 50 reports and comparisons, archived ones included.';
    const updateRun = vi
      .fn<BobApi['updateRun']>()
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: false, kind: 'refused', error: line });
    const { api } = fakeApi({ updateRun });
    await mount(api);
    await rowMenu(idOf(1));
    await click(byTestId('bob-history-menu-favorite'));
    await flush();
    expect(updateRun).toHaveBeenLastCalledWith({ id: idOf(1), favorite: true });
    expect(titles()).toEqual(['site2.io']);

    await rowMenu(idOf(2));
    await click(byTestId('bob-history-menu-favorite'));
    await flush();
    expect(byTestId('bob-history-notice')?.textContent).toContain(line);
    expect(titles()).toEqual(['site2.io']);
    await click(byTestId('bob-history-tab-favorites'));
    expect(titles()).toEqual(['site1.io']);
    expect(api.history).toHaveBeenCalledTimes(1);
  });

  it('archives a run into the Archived list, and restores it when the change fails', async () => {
    const updateRun = vi
      .fn<BobApi['updateRun']>()
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: false, kind: 'failed', error: 'Saving the change failed.' });
    const history = vi.fn<BobApi['history']>(async request => ({
      ok: true,
      page: { rows: request.list === 'archived' ? [] : [runRow(1), runRow(2)], cursor: null },
    }));
    const { api } = fakeApi({ updateRun, history });
    await mount(api);
    await click(byTestId('bob-history-tab-archived'));
    await flush();
    expect(byTestId('bob-history-empty')).not.toBeNull();
    await click(byTestId('bob-history-tab-recent'));
    await rowMenu(idOf(1));
    await click(byTestId('bob-history-menu-archive'));
    await flush();
    expect(updateRun).toHaveBeenLastCalledWith({ id: idOf(1), archived: true });
    expect(titles()).toEqual(['site2.io']);
    await click(byTestId('bob-history-tab-archived'));
    expect(titles()).toEqual(['site1.io']);

    await rowMenu(idOf(1));
    await click(byTestId('bob-history-menu-archive'));
    await flush();
    expect(updateRun).toHaveBeenLastCalledWith({ id: idOf(1), archived: false });
    expect(titles()).toEqual(['site1.io']);
    expect(byTestId('bob-history-notice')?.textContent).toContain('Saving the change failed.');
  });

  it('marks a signed-in row and describes the capture cleanup request', async () => {
    const { api } = fakeApi({
      history: vi.fn<BobApi['history']>(async () => ({
        ok: true,
        page: { rows: [runRow(1, { signedIn: true }), runRow(2)], cursor: null },
      })),
    });
    await mount(api);
    expect(allByTestId('bob-history-row-signed-in')).toHaveLength(1);
    expect(rowEl(idOf(1))?.querySelector('[data-testid="bob-history-row-signed-in"]')).not.toBeNull();
    expect(rowEl(idOf(2))?.querySelector('[data-testid="bob-history-row-signed-in"]')).toBeNull();

    await rowMenu(idOf(1));
    await click(byTestId('bob-history-menu-delete'));
    expect(byTestId('bob-history-delete-text')?.textContent).toContain('requests deletion of the pages uploaded');
  });

  it('keeps the ordinary delete text for a run read signed out', async () => {
    const { api } = fakeApi();
    await mount(api);
    await rowMenu(idOf(1));
    await click(byTestId('bob-history-menu-delete'));
    expect(byTestId('bob-history-delete-text')?.textContent).toContain('here and on the web');
  });

  it('deletes a run after confirming', async () => {
    const onDeleted = vi.fn();
    const { api } = fakeApi();
    await mount(api, { onDeleted });
    await rowMenu(idOf(1));
    await click(byTestId('bob-history-menu-delete'));
    await click(byTestId('bob-history-delete-confirm-btn'));
    await flush();
    expect(api.deleteRun).toHaveBeenCalledExactlyOnceWith(idOf(1));
    expect(titles()).toEqual(['site2.io']);
    expect(onDeleted).toHaveBeenCalledWith(expect.objectContaining({ kind: 'run', runId: idOf(1) }));
  });

  it('lists a read started here on top, keeps it when Bob refuses to delete it while reading, and files it once it settles', async () => {
    const line = 'This report is still being read. Delete it once it is finished.';
    const onDeleted = vi.fn();
    const { api, push } = fakeApi({
      deleteRun: vi.fn<BobApi['deleteRun']>(async () => ({ ok: false, kind: 'refused', error: line })),
    });
    const started = { runId: idOf(7), url: 'acme.io', createdAt: new Date().toISOString() };
    await mount(api, { started, onDeleted });
    expect(titles()[0]).toBe('acme.io');
    expect(rowEl(idOf(7))?.textContent).toContain('Reading');

    await rowMenu(idOf(7));
    expect(byTestId('bob-history-menu-favorite')).toBeNull();
    await click(byTestId('bob-history-menu-delete'));
    await click(byTestId('bob-history-delete-confirm-btn'));
    await flush();
    expect(api.deleteRun).toHaveBeenCalledWith(idOf(7));
    expect(byTestId('bob-history-notice')?.textContent).toContain(line);
    expect(titles()[0]).toBe('acme.io');
    expect(onDeleted).not.toHaveBeenCalled();

    const settled = {
      runId: idOf(7),
      url: 'acme.io',
      status: 'ok',
      createdAt: started.createdAt,
      appPath: '/',
    } as BobRun;
    await push({ runId: idOf(7), run: settled, stopped: { reason: 'settled' } });
    expect(rowEl(idOf(7))?.textContent).not.toContain('Reading');
    expect(api.history).toHaveBeenCalledTimes(1);
  });

  it('stops showing a started read as reading once a refresh lists it', async () => {
    const history = vi
      .fn<BobApi['history']>()
      .mockResolvedValueOnce({ ok: true, page: { rows: [runRow(1)], cursor: null } })
      .mockResolvedValueOnce({ ok: true, page: { rows: [runRow(7), runRow(1)], cursor: null } });
    const { api } = fakeApi({ history });
    await mount(api, { started: { runId: idOf(7), url: 'site7.io', createdAt: new Date().toISOString() } });
    expect(rowEl(idOf(7))?.textContent).toContain('Reading');
    await click(byTestId('bob-history-refresh-btn'));
    await flush();
    expect(rowEl(idOf(7))?.textContent).not.toContain('Reading');
    await rowMenu(idOf(7));
    expect(byTestId('bob-history-menu-favorite')).not.toBeNull();
  });

  it('retains the settled state if a delete of an in-progress read is refused after settlement', async () => {
    let respond!: (result: Awaited<ReturnType<BobApi['deleteRun']>>) => void;
    const deleteRun = vi.fn<BobApi['deleteRun']>(() => new Promise(resolve => (respond = resolve)));
    const { api, push } = fakeApi({ deleteRun });
    const started = { runId: idOf(7), url: 'https://acme.io', createdAt: new Date().toISOString() };
    await mount(api, { started });
    await rowMenu(started.runId);
    await click(byTestId('bob-history-menu-delete'));
    await click(byTestId('bob-history-delete-confirm-btn'));
    await push({
      runId: started.runId,
      run: { ...started, status: 'ok', appPath: '/' },
      stopped: { reason: 'settled' },
    });
    await act(async () => respond({ ok: false, kind: 'refused', error: 'This report is still being read.' }));
    expect(rowEl(started.runId)).not.toBeNull();
    expect(rowEl(started.runId)?.textContent).not.toContain('Reading');
    expect(byTestId('bob-history-notice')?.textContent).toContain('This report is still being read.');
  });

  it('reports a failed refresh and keeps the previously loaded history', async () => {
    const history = vi
      .fn<BobApi['history']>()
      .mockResolvedValueOnce({ ok: true, page: { rows: [runRow(1)], cursor: null } })
      .mockResolvedValueOnce({ ok: false, kind: 'failed', error: 'Listing past reads failed.' });
    const { api } = fakeApi({ history });
    await mount(api);
    await click(byTestId('bob-history-refresh-btn'));
    expect(titles()).toEqual(['site1.io']);
    expect(byTestId('bob-history-notice')?.textContent).toContain('Listing past reads failed.');
  });

  it('shows a list failure with a retry', async () => {
    const history = vi
      .fn<BobApi['history']>()
      .mockResolvedValueOnce({ ok: false, kind: 'failed', error: 'Listing past reads failed.' })
      .mockResolvedValueOnce({ ok: true, page: { rows: [runRow(1)], cursor: null } });
    const { api } = fakeApi({ history });
    await mount(api);
    expect(byTestId('bob-history-error')?.textContent).toContain('Listing past reads failed.');
    await click(byTestId('bob-history-retry-btn'));
    await flush();
    expect(titles()).toEqual(['site1.io']);
  });
});
