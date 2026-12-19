// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccountSelection } from '@shared/account';
import type { BobApi, BobHistoryRow, BobRun, BobRunChangedEvent } from '@shared/bob';
import { BobMain } from './BobPlace';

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

const RUN_ID = '0b9e3c1a-4f7d-4c2e-9a1b-2d3e4f5a6b7c';
const PERSONAL = { id: 'u1', name: 'Personal', personal: true, credits: 100 };

let root: Root | null = null;
let host: HTMLElement | null = null;

beforeEach(() => {
  window.localStorage.clear();
  const selection: AccountSelection = { accounts: [PERSONAL], selected: PERSONAL, droppedOrganizationId: null };
  (window as unknown as { b4m: unknown }).b4m = {
    account: { getSelection: async () => selection, onSelectionChanged: () => () => {} },
  };
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

async function mount(node: React.ReactNode) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root?.render(<CssVarsProvider>{node}</CssVarsProvider>));
}

async function rerender(node: React.ReactNode) {
  await act(async () => root?.render(<CssVarsProvider>{node}</CssVarsProvider>));
}

const byTestId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const flush = () => act(async () => {});

const run = (extra: Partial<BobRun> = {}): BobRun => ({
  runId: RUN_ID,
  url: 'https://acme.io/pricing',
  status: 'reading',
  progress: { done: 1, total: 5 },
  createdAt: new Date().toISOString(),
  appPath: `/bob/run/${RUN_ID}`,
  ...extra,
});

function fakeApi(overrides: Partial<BobApi> = {}) {
  const listeners = new Set<(event: BobRunChangedEvent) => void>();
  const api: BobApi = {
    availability: vi.fn(async () => 'available' as const),
    start: vi.fn<BobApi['start']>(async () => ({ ok: true, runId: RUN_ID })),
    read: vi.fn<BobApi['read']>(async () => ({ ok: true, run: run() })),
    quota: vi.fn<BobApi['quota']>(async () => ({ ok: true, quota: { limit: 10, left: 7, nextSlotAt: null } })),
    screenshot: vi.fn<BobApi['screenshot']>(async () => ({ ok: false, kind: 'failed', error: 'No screenshot.' })),
    report: vi.fn<BobApi['report']>(async () => ({ ok: false, kind: 'failed', error: 'No full report.' })),
    rechecks: vi.fn<BobApi['rechecks']>(async () => ({ ok: false, kind: 'failed', error: 'No history.' })),
    recheck: vi.fn<BobApi['recheck']>(async () => ({ ok: false, kind: 'failed', error: 'No re-check.' })),
    publishReport: vi.fn<BobApi['publishReport']>(),
    publishComparison: vi.fn<BobApi['publishComparison']>(),
    downloadReport: vi.fn<BobApi['downloadReport']>(),
    watch: vi.fn<BobApi['watch']>(async () => ({ ok: true })),
    unwatch: vi.fn(async () => {}),
    onRunChanged: vi.fn((listener: (event: BobRunChangedEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }),
    compareStart: vi.fn(),
    compareRead: vi.fn(),
    compareCandidates: vi.fn<BobApi['compareCandidates']>(async () => ({ ok: true, candidates: [] })),
    compareWatch: vi.fn(),
    compareUnwatch: vi.fn(async () => {}),
    onComparisonChanged: vi.fn(() => () => {}),
    history: vi.fn<BobApi['history']>(async () => ({ ok: true, page: { rows: [], cursor: null } })),
    updateRun: vi.fn<BobApi['updateRun']>(async () => ({ ok: true })),
    deleteRun: vi.fn<BobApi['deleteRun']>(async () => ({ ok: true })),
    ...overrides,
  };
  const push = (event: BobRunChangedEvent) => act(async () => listeners.forEach(listener => listener(event)));
  return { api, push, listeners };
}

async function typeUrl(value: string) {
  await act(async () => {
    const input = byTestId('bob-url-input') as HTMLInputElement;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function start(value = 'acme.io') {
  await typeUrl(value);
  await act(async () => byTestId('bob-start-btn')?.click());
  await flush();
}

describe('the Bob place', () => {
  it('shows the billing account and the runs left before a start', async () => {
    const { api } = fakeApi();
    await mount(<BobMain api={api} accountKey="a" />);
    await flush();
    expect(byTestId('bob-billing')?.textContent).toBe('Billed to Personal');
    expect(byTestId('bob-quota')?.textContent).toContain('7 of 10 reads left today.');
  });

  it('starts a read and opens it, watching it until it settles', async () => {
    const { api } = fakeApi();
    await mount(<BobMain api={api} accountKey="a" />);
    await start(' acme.io ');
    expect(api.start).toHaveBeenCalledExactlyOnceWith({ url: 'acme.io' });
    expect(api.read).toHaveBeenCalledWith(RUN_ID);
    expect(api.watch).toHaveBeenCalledWith(RUN_ID);
    expect(byTestId('bob-reading-site')?.textContent).toBe('acme.io');
    expect(byTestId('bob-reading-progress')?.textContent).toBe('1 of 5 readers done');
    expect(byTestId('bob-reading-elapsed')).not.toBeNull();
  });

  it("shows a refusal in Bob's words and stays on the start screen", async () => {
    const { api } = fakeApi({
      start: vi.fn(async () => ({
        ok: false as const,
        kind: 'refused' as const,
        error: 'You have used your 10 runs today.',
      })),
    });
    await mount(<BobMain api={api} accountKey="a" />);
    await start();
    expect(byTestId('bob-start-refusal')?.textContent).toBe('You have used your 10 runs today.');
    expect(byTestId('bob-start')).not.toBeNull();
    expect(api.read).not.toHaveBeenCalled();
  });

  it('shows a refusal of the address next to the field, and clears it on edit', async () => {
    const line = "Bob couldn't find a site at acme.invalid. Check the spelling of the address.";
    const { api } = fakeApi({
      start: vi.fn(async () => ({ ok: false as const, kind: 'failed' as const, error: line, field: 'url' })),
    });
    await mount(<BobMain api={api} accountKey="a" />);
    await start('acme.invalid');
    expect(byTestId('bob-url-error')?.textContent).toBe(line);
    expect(byTestId('bob-start-error')).toBeNull();
    await typeUrl('acme.io');
    expect(byTestId('bob-url-error')).toBeNull();
  });

  it('follows pushed progress, then hands a settled run to the report', async () => {
    const { api, push } = fakeApi();
    await mount(<BobMain api={api} accountKey="a" />);
    await start();
    await push({ runId: RUN_ID, run: run({ progress: { done: 4, total: 5 } }) });
    expect(byTestId('bob-reading-progress')?.textContent).toBe('4 of 5 readers done');
    await push({ runId: 'someone-else', run: run({ runId: 'x', progress: { done: 5, total: 5 } }) });
    expect(byTestId('bob-reading-progress')?.textContent).toBe('4 of 5 readers done');
    await push({
      runId: RUN_ID,
      run: run({ status: 'ok', reportMarkdown: '## Findings\n\n**Pricing** is hard to find.' }),
      stopped: { reason: 'settled' },
    });
    expect(byTestId('bob-reading')).toBeNull();
    expect(byTestId('bob-report-markdown')?.querySelector('h2')?.textContent).toBe('Findings');
  });

  it("shows a failed run with the run's error", async () => {
    const { api, push } = fakeApi();
    await mount(<BobMain api={api} accountKey="a" />);
    await start();
    await push({
      runId: RUN_ID,
      run: run({ status: 'failed', error: 'The site blocked the readers.' }),
      stopped: { reason: 'settled' },
    });
    expect(byTestId('bob-run-failed')?.textContent).toContain('The site blocked the readers.');
    await act(async () => byTestId('bob-start-over-btn')?.click());
    expect(byTestId('bob-start')).not.toBeNull();
  });

  it('says when main stops following an unsettled read, and checks again on request', async () => {
    const { api, push } = fakeApi();
    await mount(<BobMain api={api} accountKey="a" />);
    await start();
    await push({ runId: RUN_ID, stopped: { reason: 'timed-out' } });
    expect(byTestId('bob-reading-stopped')?.textContent).toContain('taking longer than usual');
    await act(async () => byTestId('bob-reading-retry-btn')?.click());
    await flush();
    expect(byTestId('bob-reading-stopped')).toBeNull();
    expect(api.watch).toHaveBeenCalledTimes(2);
  });

  it('leaves no poller behind when the place goes away, and resumes the read on return', async () => {
    const { api, listeners } = fakeApi();
    await mount(<BobMain api={api} accountKey="a" />);
    await start();
    act(() => root?.unmount());
    expect(api.unwatch).toHaveBeenCalledWith(RUN_ID);
    expect(listeners.size).toBe(0);
    host?.remove();

    await mount(<BobMain api={api} accountKey="a" />);
    await flush();
    expect(byTestId('bob-reading')).not.toBeNull();
    expect(api.watch).toHaveBeenCalledTimes(2);
  });

  it('watches nothing when the place goes away mid-start, and resumes the accepted read on return', async () => {
    let accept!: (value: { ok: true; runId: string }) => void;
    const { api, listeners } = fakeApi({
      start: vi.fn<BobApi['start']>(() => new Promise(resolve => (accept = resolve))),
    });
    await mount(<BobMain api={api} accountKey="a" />);
    await start();
    act(() => root?.unmount());
    host?.remove();
    await act(async () => accept({ ok: true, runId: RUN_ID }));
    expect(api.watch).not.toHaveBeenCalled();
    expect(listeners.size).toBe(0);

    await mount(<BobMain api={api} accountKey="a" />);
    await flush();
    expect(byTestId('bob-reading')).not.toBeNull();
    expect(api.watch).toHaveBeenCalledExactlyOnceWith(RUN_ID);
  });

  it('keeps each account to its own read', async () => {
    const { api, listeners } = fakeApi();
    await mount(<BobMain api={api} accountKey="a" />);
    await start();
    await rerender(<BobMain api={api} accountKey="b" />);
    await flush();
    expect(api.unwatch).toHaveBeenCalledWith(RUN_ID);
    expect(listeners.size).toBe(0);
    expect(byTestId('bob-start')).not.toBeNull();

    await rerender(<BobMain api={api} accountKey="a" />);
    await flush();
    expect(byTestId('bob-reading')).not.toBeNull();
  });

  it('offers Check again when following the read cannot start', async () => {
    window.localStorage.setItem('b4m.bob.openRun', JSON.stringify({ a: RUN_ID }));
    const { api } = fakeApi({
      watch: vi.fn<BobApi['watch']>(async () => {
        throw new Error('The bridge went away.');
      }),
    });
    await mount(<BobMain api={api} accountKey="a" />);
    await flush();
    expect(byTestId('bob-reading')).not.toBeNull();
    expect(byTestId('bob-reading-stopped')?.textContent).toContain('The bridge went away.');
  });

  it('shows the report view for a settled run and keeps start over reachable', async () => {
    window.localStorage.setItem('b4m.bob.openRun', JSON.stringify({ a: RUN_ID }));
    const { api } = fakeApi({
      read: vi.fn(async () => ({ ok: true as const, run: run({ status: 'ok', reportMarkdown: 'Done.' }) })),
    });
    await mount(<BobMain api={api} accountKey="a" />);
    await flush();
    expect(byTestId('bob-report')).not.toBeNull();
    expect(api.report).toHaveBeenCalledWith(RUN_ID);
    await act(async () => byTestId('bob-start-over-btn')?.click());
    expect(byTestId('bob-start')).not.toBeNull();
  });

  it('opens a settled report from history and reaches both actions with the Markdown fallback', async () => {
    const link = 'https://app.example.com/p/u/u1/bob-report';
    const row: BobHistoryRow = {
      kind: 'run',
      runId: RUN_ID,
      url: 'https://acme.io/pricing',
      createdAt: '2026-12-17T10:00:00.000Z',
      favorite: false,
    };
    const { api } = fakeApi({
      history: vi.fn<BobApi['history']>(async () => ({ ok: true, page: { rows: [row], cursor: null } })),
      read: vi.fn<BobApi['read']>(async () => ({ ok: true, run: run({ status: 'ok', reportMarkdown: 'Done.' }) })),
      publishReport: vi.fn<BobApi['publishReport']>(async () => ({
        ok: true,
        share: { url: link, visibility: 'private', republished: false },
      })),
      downloadReport: vi.fn<BobApi['downloadReport']>(async () => ({ ok: true, saved: true })),
    });
    await mount(<BobMain api={api} accountKey="a" />);
    await flush();
    await act(async () => byTestId('bob-history-row-open-btn')?.click());
    expect(api.report).toHaveBeenCalledWith(RUN_ID);
    expect(byTestId('bob-report-markdown')?.textContent).toContain('Done.');
    expect(api.publishReport).not.toHaveBeenCalled();
    await act(async () => byTestId('bob-report-share-btn')?.click());
    expect(api.publishReport).toHaveBeenCalledExactlyOnceWith(RUN_ID);
    expect(byTestId('bob-report-share-open')?.getAttribute('href')).toBe(link);
    await act(async () => byTestId('bob-download-md-btn')?.click());
    expect(api.downloadReport).toHaveBeenCalledExactlyOnceWith(RUN_ID);
    expect(byTestId('bob-download-saved')?.textContent).toBe('Saved');
  });

  it('does not watch a run that has already settled', async () => {
    window.localStorage.setItem('b4m.bob.openRun', JSON.stringify({ a: RUN_ID }));
    const { api } = fakeApi({
      read: vi.fn(async () => ({ ok: true as const, run: run({ status: 'ok', reportMarkdown: 'Done.' }) })),
    });
    await mount(<BobMain api={api} accountKey="a" />);
    await flush();
    expect(byTestId('bob-report-markdown')?.textContent).toContain('Done.');
    expect(api.watch).not.toHaveBeenCalled();
  });

  it('files a newly started read that settles before the first status check', async () => {
    const { api } = fakeApi({
      read: vi.fn(async () => ({ ok: true as const, run: run({ status: 'ok', reportMarkdown: 'Done.' }) })),
    });
    await mount(<BobMain api={api} accountKey="a" />);
    await start();

    expect(byTestId('bob-report-markdown')?.textContent).toContain('Done.');
    expect(api.watch).not.toHaveBeenCalled();
    expect(byTestId('bob-history-row-subtitle')).not.toBeNull();
    expect(byTestId('bob-history-row-subtitle')?.textContent).not.toBe('Reading');
  });

  it('keeps a newer selection open when a previous report is deleted', async () => {
    const otherId = 'f5bae2a3-493d-433f-86dc-f427397bfe16';
    const rows: BobHistoryRow[] = [RUN_ID, otherId].map(runId => ({
      kind: 'run',
      runId,
      url: 'https://acme.io',
      createdAt: new Date().toISOString(),
      favorite: false,
    }));
    let respond!: (result: Awaited<ReturnType<BobApi['deleteRun']>>) => void;
    const { api } = fakeApi({
      history: vi.fn(async () => ({ ok: true as const, page: { rows, cursor: null } })),
      read: vi.fn(async (runId: string) => ({ ok: true as const, run: run({ runId, status: 'ok' }) })),
      deleteRun: vi.fn<BobApi['deleteRun']>(() => new Promise(resolve => (respond = resolve))),
    });
    const clickRow = (id: string, element: string) =>
      act(async () => document.querySelector<HTMLElement>(`[data-row-id="${id}"] [data-testid="${element}"]`)?.click());
    await mount(<BobMain api={api} accountKey="a" />);
    await clickRow(RUN_ID, 'bob-history-row-open-btn');
    expect(api.report).toHaveBeenLastCalledWith(RUN_ID);
    await clickRow(RUN_ID, 'bob-history-row-menu-btn');
    await act(async () => byTestId('bob-history-menu-delete')?.click());
    await act(async () => byTestId('bob-history-delete-confirm-btn')?.click());
    await clickRow(otherId, 'bob-history-row-open-btn');
    expect(api.report).toHaveBeenLastCalledWith(otherId);
    await act(async () => respond({ ok: true }));

    expect(api.deleteRun).toHaveBeenCalledExactlyOnceWith(RUN_ID);
    expect(byTestId('bob-report')).not.toBeNull();
    expect(byTestId('bob-start')).toBeNull();
    expect(JSON.parse(window.localStorage.getItem('b4m.bob.openRun') ?? '{}')).toEqual({ a: otherId });
  });

  it('opens and deletes a history comparison by its comparison ID', async () => {
    const comparisonId = '2d9e3c1a-4f7d-4c2e-9a1b-2d3e4f5a6b7c';
    const themRunId = 'f5bae2a3-493d-433f-86dc-f427397bfe16';
    const row: BobHistoryRow = {
      kind: 'comparison',
      comparisonId,
      you: 'https://acme.io',
      them: 'https://rival.io',
      youRunId: RUN_ID,
      themRunId,
      createdAt: new Date().toISOString(),
      favorite: false,
    };
    const { api } = fakeApi({
      history: vi.fn<BobApi['history']>(async () => ({ ok: true, page: { rows: [row], cursor: null } })),
      compareRead: vi.fn<BobApi['compareRead']>(async () => ({
        ok: true,
        comparison: {
          comparisonId,
          status: 'ok',
          summaryMarkdown: 'Comparison summary.',
          you: run({ status: 'ok', url: row.you }),
          them: run({ status: 'ok', runId: themRunId, url: row.them }),
          appPath: `/bob?compare=${comparisonId}`,
        },
      })),
    });
    await mount(<BobMain api={api} accountKey="a" />);
    await act(async () => byTestId('bob-history-row-open-btn')?.click());
    expect(api.compareRead).toHaveBeenCalledExactlyOnceWith(comparisonId);
    expect(api.read).not.toHaveBeenCalled();
    expect(api.compareStart).not.toHaveBeenCalled();
    expect(byTestId('bob-history-row-open-btn')?.getAttribute('aria-current')).toBe('true');
    expect(byTestId('bob-compare-summary')?.textContent).toContain('Comparison summary.');

    await act(async () => byTestId('bob-history-row-menu-btn')?.click());
    await act(async () => byTestId('bob-history-menu-delete')?.click());
    await act(async () => byTestId('bob-history-delete-confirm-btn')?.click());
    expect(api.deleteRun).toHaveBeenCalledExactlyOnceWith(comparisonId);
    expect(byTestId('bob-history-row-open-btn')).toBeNull();
    expect(byTestId('bob-compare')).toBeNull();
    expect(byTestId('bob-start')).not.toBeNull();
    expect(JSON.parse(window.localStorage.getItem('b4m.bob.openRun') ?? '{}')).toEqual({});
  });
});
