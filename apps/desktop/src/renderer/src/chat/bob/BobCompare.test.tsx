// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccountSelection } from '@shared/account';
import type { BobApi, BobComparison, BobComparisonChangedEvent, BobRun } from '@shared/bob';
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
const OTHER_ID = '1c9e3c1a-4f7d-4c2e-9a1b-2d3e4f5a6b7c';
const COMPARISON_ID = '2d9e3c1a-4f7d-4c2e-9a1b-2d3e4f5a6b7c';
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

const byTestId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const flush = () => act(async () => {});
const click = (id: string) => act(async () => byTestId(id)?.click());

function deferredStart() {
  type StartResult = Awaited<ReturnType<BobApi['compareStart']>>;
  let resolve!: (result: StartResult) => void;
  const promise = new Promise<StartResult>(done => {
    resolve = done;
  });
  return { promise, resolve };
}

const side = (url: string, extra: Partial<BobRun> = {}): BobRun => ({
  runId: url,
  url: `https://${url}`,
  status: 'reading',
  progress: { done: 1, total: 5 },
  createdAt: new Date().toISOString(),
  appPath: `/bob/run/${url}`,
  ...extra,
});

const comparison = (extra: Partial<BobComparison> = {}): BobComparison => ({
  comparisonId: COMPARISON_ID,
  status: 'reading',
  you: side('acme.io'),
  them: side('rival.io'),
  summaryMarkdown: null,
  appPath: `/bob?compare=${COMPARISON_ID}`,
  ...extra,
});

function fakeApi(overrides: Partial<BobApi> = {}) {
  const listeners = new Set<(event: BobComparisonChangedEvent) => void>();
  const api: BobApi = {
    cookies: {
      state: vi.fn(async () => ({ ok: false, kind: 'failed', error: 'none' })),
    } as unknown as BobApi['cookies'],
    availability: vi.fn(async () => 'available' as const),
    start: vi.fn(),
    read: vi.fn<BobApi['read']>(async () => ({ ok: true, run: side('acme.io', { status: 'ok', runId: RUN_ID }) })),
    quota: vi.fn<BobApi['quota']>(async () => ({ ok: true, quota: { limit: 10, left: 7, nextSlotAt: null } })),
    screenshot: vi.fn(),
    report: vi.fn<BobApi['report']>(async () => ({ ok: false, kind: 'failed', error: 'No full report.' })),
    rechecks: vi.fn<BobApi['rechecks']>(async () => ({ ok: false, kind: 'failed', error: 'No history.' })),
    recheck: vi.fn(),
    publishReport: vi.fn<BobApi['publishReport']>(),
    publishComparison: vi.fn<BobApi['publishComparison']>(),
    downloadReport: vi.fn<BobApi['downloadReport']>(),
    watch: vi.fn<BobApi['watch']>(async () => ({ ok: true })),
    unwatch: vi.fn(async () => {}),
    onRunChanged: vi.fn(() => () => {}),
    panels: vi.fn<BobApi['panels']>(async () => ({ ok: true, panels: [] })),
    savePanel: vi.fn(),
    deletePanel: vi.fn(),
    readers: vi.fn<BobApi['readers']>(async () => ({ ok: true, readers: [] })),
    saveReader: vi.fn(),
    deleteReader: vi.fn(),
    classify: vi.fn<BobApi['classify']>(async () => ({ ok: true, suggestion: null })),
    compareStart: vi.fn<BobApi['compareStart']>(async () => ({ ok: true, comparisonId: COMPARISON_ID })),
    compareRead: vi.fn<BobApi['compareRead']>(async () => ({ ok: true, comparison: comparison() })),
    compareCandidates: vi.fn<BobApi['compareCandidates']>(async () => ({ ok: true, candidates: [] })),
    compareWatch: vi.fn<BobApi['compareWatch']>(async () => ({ ok: true })),
    compareUnwatch: vi.fn(async () => {}),
    history: vi.fn<BobApi['history']>(async () => ({ ok: true, page: { rows: [], cursor: null } })),
    updateRun: vi.fn<BobApi['updateRun']>(async () => ({ ok: true })),
    deleteRun: vi.fn<BobApi['deleteRun']>(async () => ({ ok: true })),
    onComparisonChanged: vi.fn((listener: (event: BobComparisonChangedEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }),
    ...overrides,
  };
  const push = (event: BobComparisonChangedEvent) => act(async () => listeners.forEach(listener => listener(event)));
  return { api, push, listeners };
}

async function typeInto(id: string, value: string) {
  await act(async () => {
    const input = byTestId(id) as HTMLInputElement;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function startComparison(you = 'acme.io', them = 'rival.io') {
  await click('bob-mode-compare-tab');
  await typeInto('bob-compare-you-input', you);
  await typeInto('bob-compare-them-input', them);
  await click('bob-compare-start-btn');
  await flush();
}

describe('comparing two sites in the Bob place', () => {
  it('shows the billing account and the quota on the compare entry', async () => {
    const { api } = fakeApi();
    await mount(<BobMain api={api} accountKey="a" />);
    await click('bob-mode-compare-tab');
    await flush();
    expect(byTestId('bob-compare-billing')?.textContent).toContain('Billed to Personal');
    expect(byTestId('bob-compare-quota')?.textContent).toContain('7 of 10 reads left today.');
  });

  it('starts a comparison and follows both sides as they read', async () => {
    const { api, push } = fakeApi();
    await mount(<BobMain api={api} accountKey="a" />);
    await startComparison(' acme.io ', 'rival.io');
    expect(api.compareStart).toHaveBeenCalledExactlyOnceWith({ you: 'acme.io', them: 'rival.io' });
    expect(api.compareRead).toHaveBeenCalledWith(COMPARISON_ID);
    expect(api.compareWatch).toHaveBeenCalledWith(COMPARISON_ID);
    expect(byTestId('bob-compare-title')?.textContent).toBe('acme.io vs rival.io');
    expect(byTestId('bob-compare-side-you-status')?.textContent).toBe('1 of 5 readers done');

    await push({
      comparisonId: COMPARISON_ID,
      comparison: comparison({ you: side('acme.io', { progress: { done: 3, total: 5 } }) }),
    });
    expect(byTestId('bob-compare-side-you-status')?.textContent).toBe('3 of 5 readers done');
    await push({
      comparisonId: 'other',
      comparison: comparison({ you: side('acme.io', { progress: { done: 5, total: 5 } }) }),
    });
    expect(byTestId('bob-compare-side-you-status')?.textContent).toBe('3 of 5 readers done');
  });

  it('keeps a pending start with the submitting account across navigation', async () => {
    const { promise, resolve } = deferredStart();
    const { api } = fakeApi({
      compareStart: vi.fn(() => promise),
      history: vi.fn<BobApi['history']>(async () => ({
        ok: true,
        page: {
          rows: [
            { kind: 'run', runId: RUN_ID, url: 'https://acme.io', createdAt: '2026-12-10T00:00:00Z', favorite: false },
          ],
          cursor: null,
        },
      })),
    });
    const renderAccount = (accountKey: string) =>
      act(async () =>
        root?.render(
          <CssVarsProvider>
            <BobMain api={api} accountKey={accountKey} />
          </CssVarsProvider>
        )
      );
    await mount(<BobMain api={api} accountKey="starting-account" />);
    await startComparison();
    await click('bob-mode-read-tab');
    expect(byTestId('bob-tab-panels')?.getAttribute('aria-disabled')).toBe('true');
    expect(byTestId('bob-tab-readers')?.getAttribute('aria-disabled')).toBe('true');
    expect(byTestId('bob-history-row-open-btn')).toHaveProperty('disabled', true);
    expect(byTestId('bob-compare-start')).not.toBeNull();
    expect(byTestId('bob-start')).toBeNull();

    await renderAccount('b');
    expect(byTestId('bob-start')).not.toBeNull();
    expect(api.compareRead).not.toHaveBeenCalled();

    await renderAccount('starting-account');
    expect(byTestId('bob-pending-start')).not.toBeNull();
    expect(byTestId('bob-compare-start-btn')).toBeNull();
    await act(async () => resolve({ ok: true, comparisonId: COMPARISON_ID }));
    expect(byTestId('bob-compare-title')?.textContent).toBe('acme.io vs rival.io');
    expect(api.compareStart).toHaveBeenCalledTimes(1);
    expect(api.compareWatch).toHaveBeenCalledExactlyOnceWith(COMPARISON_ID);
    expect(byTestId('bob-history-row-open-btn')).toHaveProperty('disabled', false);

    await renderAccount('b');
    expect(byTestId('bob-start')).not.toBeNull();
    expect(api.compareUnwatch).toHaveBeenCalledExactlyOnceWith(COMPARISON_ID);
  });

  it('restores the start form when a pending request fails after returning', async () => {
    const { promise, resolve } = deferredStart();
    const { api } = fakeApi({ compareStart: vi.fn(() => promise) });
    await mount(<BobMain api={api} accountKey="refused-account" />);
    await startComparison();
    await act(async () => root?.render(null));
    await act(async () =>
      root?.render(
        <CssVarsProvider>
          <BobMain api={api} accountKey="refused-account" />
        </CssVarsProvider>
      )
    );
    expect(byTestId('bob-pending-start')).not.toBeNull();
    await act(async () => resolve({ ok: false, kind: 'refused', error: 'Not enough credits.' }));
    expect(host?.textContent).toContain('Not enough credits.');
    expect(byTestId('bob-mode-compare-tab')).toHaveProperty('disabled', false);
    expect(api.compareRead).not.toHaveBeenCalled();
  });

  it("shows a refusal in Bob's words, and a refused address next to its side", async () => {
    const compareStart = vi
      .fn<BobApi['compareStart']>()
      .mockResolvedValueOnce({ ok: false, kind: 'refused', error: 'A comparison uses two runs; you have one left.' })
      .mockResolvedValueOnce({ ok: false, kind: 'failed', error: "Bob couldn't find rival.invalid.", field: 'them' });
    const { api } = fakeApi({ compareStart });
    await mount(<BobMain api={api} accountKey="a" />);
    await startComparison();
    expect(byTestId('bob-compare-refusal')?.textContent).toBe('A comparison uses two runs; you have one left.');
    expect(api.compareRead).not.toHaveBeenCalled();

    await click('bob-compare-start-btn');
    await flush();
    expect(byTestId('bob-compare-them-error')?.textContent).toBe("Bob couldn't find rival.invalid.");
    expect(byTestId('bob-compare-refusal')).toBeNull();
    await typeInto('bob-compare-them-input', 'rival.com');
    expect(byTestId('bob-compare-them-error')).toBeNull();
  });

  it('shows one side failing while the other keeps reading', async () => {
    const { api, push } = fakeApi();
    await mount(<BobMain api={api} accountKey="a" />);
    await startComparison();
    await push({
      comparisonId: COMPARISON_ID,
      comparison: comparison({ them: side('rival.io', { status: 'failed', error: 'The site blocked the readers.' }) }),
    });
    expect(byTestId('bob-compare-side-them-status')?.textContent).toBe('The site blocked the readers.');
    expect(byTestId('bob-compare-side-you-status')?.textContent).toBe('1 of 5 readers done');
    expect(byTestId('bob-compare-result')).toBeNull();

    await push({
      comparisonId: COMPARISON_ID,
      comparison: comparison({
        status: 'ok',
        you: side('acme.io', { status: 'ok', reportMarkdown: 'Acme report.' }),
        them: side('rival.io', { status: 'failed', error: 'The site blocked the readers.' }),
      }),
      stopped: { reason: 'settled' },
    });
    expect(byTestId('bob-compare-report-you')?.textContent).toContain('Acme report.');
    expect(byTestId('bob-compare-report-them')).toBeNull();
  });

  it('shows the write-up and prepares a private web copy once the comparison is ready', async () => {
    const publishComparison = vi.fn<BobApi['publishComparison']>(async () => ({
      ok: true,
      share: { url: 'https://app.example.com/p/comparison', visibility: 'private', republished: false },
    }));
    const { api, push } = fakeApi({ publishComparison });
    await mount(<BobMain api={api} accountKey="a" />);
    await startComparison();
    expect(byTestId('bob-compare-share')).toBeNull();
    await push({
      comparisonId: COMPARISON_ID,
      comparison: comparison({
        status: 'ok',
        you: side('acme.io', { status: 'ok', reportMarkdown: 'Acme report.' }),
        them: side('rival.io', { status: 'ok', reportMarkdown: 'Rival report.' }),
      }),
    });
    expect(byTestId('bob-compare-writeup-note')?.textContent).toContain('still coming');
    expect(byTestId('bob-compare-share')).toBeNull();

    await push({
      comparisonId: COMPARISON_ID,
      comparison: comparison({
        status: 'ok',
        you: side('acme.io', { status: 'ok', reportMarkdown: 'Acme report.' }),
        them: side('rival.io', { status: 'ok', reportMarkdown: 'Rival report.' }),
        summaryMarkdown: '## Where each one loses visitors',
      }),
      stopped: { reason: 'settled' },
    });
    expect(byTestId('bob-compare-summary')?.querySelector('h2')?.textContent).toBe('Where each one loses visitors');
    expect(byTestId('bob-compare-report-you')?.textContent).toContain('Acme report.');
    expect(byTestId('bob-compare-report-them')?.textContent).toContain('Rival report.');
    expect(byTestId('bob-compare-writeup-note')).toBeNull();
    expect(publishComparison).not.toHaveBeenCalled();
    await click('bob-compare-share-btn');
    expect(publishComparison).toHaveBeenCalledExactlyOnceWith(COMPARISON_ID);
    expect(byTestId('bob-compare-share-visibility')?.textContent).toBe('Private');
  });

  it('marks each signed-in side and offers no share for a signed-in comparison', async () => {
    const { api, push } = fakeApi();
    await mount(<BobMain api={api} accountKey="a" />);
    await startComparison();
    await push({
      comparisonId: COMPARISON_ID,
      comparison: comparison({
        status: 'ok',
        you: side('acme.io', { status: 'ok', reportMarkdown: 'Acme report.', signedIn: true }),
        them: side('rival.io', { status: 'ok', reportMarkdown: 'Rival report.' }),
        summaryMarkdown: '## Where each one loses visitors',
      }),
      stopped: { reason: 'settled' },
    });
    expect(byTestId('bob-compare-side-you-signed-in')?.textContent).toBe('Read signed in');
    expect(byTestId('bob-compare-side-them-signed-in')).toBeNull();
    expect(byTestId('bob-compare-share')).toBeNull();
  });

  it('marks a signed-in them side and offers no share', async () => {
    const { api, push } = fakeApi();
    await mount(<BobMain api={api} accountKey="a" />);
    await startComparison();
    await push({
      comparisonId: COMPARISON_ID,
      comparison: comparison({
        status: 'ok',
        you: side('acme.io', { status: 'ok', reportMarkdown: 'Acme report.' }),
        them: side('rival.io', { status: 'ok', reportMarkdown: 'Rival report.', signedIn: true }),
        summaryMarkdown: '## Where each one loses visitors',
      }),
      stopped: { reason: 'settled' },
    });
    expect(byTestId('bob-compare-side-them-signed-in')?.textContent).toBe('Read signed in');
    expect(byTestId('bob-compare-side-you-signed-in')).toBeNull();
    expect(byTestId('bob-compare-share')).toBeNull();
  });

  it('says when both sides failed', async () => {
    const failed = comparison({
      status: 'failed',
      you: side('acme.io', { status: 'failed' }),
      them: side('rival.io', { status: 'failed' }),
    });
    const { api } = fakeApi({ compareRead: vi.fn(async () => ({ ok: true as const, comparison: failed })) });
    await mount(<BobMain api={api} accountKey="a" />);
    await startComparison();
    expect(byTestId('bob-compare-failed')).not.toBeNull();
    expect(byTestId('bob-compare-share')).toBeNull();
    expect(api.compareWatch).not.toHaveBeenCalled();
  });

  it('stops watching when the place goes away, and resumes the comparison on return', async () => {
    const { api, listeners } = fakeApi();
    await mount(<BobMain api={api} accountKey="a" />);
    await startComparison();
    act(() => root?.unmount());
    host?.remove();
    expect(api.compareUnwatch).toHaveBeenCalledWith(COMPARISON_ID);
    expect(listeners.size).toBe(0);

    await mount(<BobMain api={api} accountKey="a" />);
    await flush();
    expect(byTestId('bob-compare')).not.toBeNull();
    expect(api.compareWatch).toHaveBeenCalledTimes(2);
  });

  it('offers Check again when main stops following', async () => {
    const { api, push } = fakeApi();
    await mount(<BobMain api={api} accountKey="a" />);
    await startComparison();
    await push({ comparisonId: COMPARISON_ID, stopped: { reason: 'timed-out' } });
    expect(byTestId('bob-compare-stopped')?.textContent).toContain('taking longer than usual');
    await click('bob-compare-check-again-btn');
    await flush();
    expect(byTestId('bob-compare-stopped')).toBeNull();
    expect(api.compareWatch).toHaveBeenCalledTimes(2);
  });

  it('picks a run to compare a report with, from the candidates', async () => {
    window.localStorage.setItem('b4m.bob.openRun', JSON.stringify({ a: RUN_ID }));
    const candidate = {
      runId: OTHER_ID,
      url: 'https://rival.io',
      createdAt: '2026-12-10T00:00:00.000Z',
      panel: true,
      machineRead: true,
    };
    const read = vi.fn<BobApi['read']>(async runId =>
      runId === OTHER_ID
        ? { ok: true, run: side('rival.io', { runId: OTHER_ID, status: 'ok', reportMarkdown: 'Rival report.' }) }
        : { ok: true, run: side('acme.io', { runId: RUN_ID, status: 'ok', reportMarkdown: 'Acme report.' }) }
    );
    const { api } = fakeApi({
      read,
      compareCandidates: vi.fn(async () => ({ ok: true as const, candidates: [candidate] })),
    });
    await mount(<BobMain api={api} accountKey="a" />);
    await flush();
    expect(byTestId('bob-report-markdown')?.textContent).toContain('Acme report.');
    expect(api.report).toHaveBeenCalledWith(RUN_ID);
    await click('bob-compare-with-btn');
    await flush();
    expect(byTestId('bob-compare-with-btn')?.getAttribute('aria-expanded')).toBe('true');
    expect(api.compareCandidates).toHaveBeenCalledWith(RUN_ID);
    await click(`bob-compare-candidate-${OTHER_ID}`);
    await flush();
    expect(byTestId('bob-pair-title')?.textContent).toBe('acme.io vs rival.io');
    expect(byTestId('bob-compare-report-them')?.textContent).toContain('Rival report.');
    expect(api.compareStart).not.toHaveBeenCalled();
    expect(byTestId('bob-compare-share')).toBeNull();
    await click('bob-pair-back-btn');
    expect(byTestId('bob-report')).not.toBeNull();
    expect(api.report).toHaveBeenCalledTimes(2);
  });

  it('says when there are no other runs, and when listing them fails', async () => {
    window.localStorage.setItem('b4m.bob.openRun', JSON.stringify({ a: RUN_ID }));
    const compareCandidates = vi
      .fn<BobApi['compareCandidates']>()
      .mockResolvedValueOnce({ ok: false, kind: 'failed', error: 'Run not found.' })
      .mockResolvedValueOnce({ ok: true, candidates: [] });
    const { api } = fakeApi({ compareCandidates });
    await mount(<BobMain api={api} accountKey="a" />);
    await flush();
    await click('bob-compare-with-btn');
    await flush();
    expect(byTestId('bob-compare-picker-error')?.textContent).toContain('Run not found.');
    await act(async () => byTestId('bob-compare-picker-error')?.querySelector('button')?.click());
    await flush();
    expect(byTestId('bob-compare-picker-empty')).not.toBeNull();
    await click('bob-compare-with-btn');
    expect(byTestId('bob-compare-picker')).toBeNull();
    expect(byTestId('bob-report')).not.toBeNull();
  });
});
