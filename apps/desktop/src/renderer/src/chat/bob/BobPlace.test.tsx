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
    cookies: {
      state: vi.fn(async () => ({ ok: false, kind: 'failed', error: 'none' })),
    } as unknown as BobApi['cookies'],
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
    panels: vi.fn<BobApi['panels']>(async () => ({ ok: true, panels: [] })),
    savePanel: vi.fn(),
    deletePanel: vi.fn<BobApi['deletePanel']>(async () => ({ ok: true })),
    readers: vi.fn<BobApi['readers']>(async () => ({ ok: true, readers: [] })),
    saveReader: vi.fn(),
    deleteReader: vi.fn<BobApi['deleteReader']>(async () => ({ ok: true, panels: [] })),
    classify: vi.fn<BobApi['classify']>(async () => ({ ok: true, suggestion: null })),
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
  await typeInto(byTestId('bob-url-input') as HTMLInputElement, value);
}

const PANEL_ID = 'cpanel-0123456789abcdef01234567';
const READER_ID = 'custom-0123456789abcdef01234567';
const SAVED_PANEL = { id: PANEL_ID, name: 'Buyers', basedOn: 'panel-v2', readers: ['dex', 'raj', READER_ID] };

function inputValue(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

async function typeInto(input: HTMLInputElement, value: string) {
  await act(async () => inputValue(input, value));
}

function setupPayerSwitch() {
  let notify: (next: AccountSelection) => void = () => {};
  const organization = { id: 'o1', name: 'Acme', personal: false, credits: 50 };
  const selection = (selected: typeof PERSONAL): AccountSelection => ({
    accounts: [PERSONAL, organization],
    selected,
    droppedOrganizationId: null,
  });
  (window as unknown as { b4m: unknown }).b4m = {
    account: {
      getSelection: async () => selection(PERSONAL),
      onSelectionChanged: (listener: (next: AccountSelection) => void) => {
        notify = listener;
        return () => {};
      },
    },
  };
  return () => act(async () => notify(selection(organization)));
}

async function blurUrl() {
  await act(async () => {
    const input = byTestId('bob-url-input') as HTMLInputElement;
    input.focus();
    input.blur();
  });
  await flush();
}

async function pickOption(selectTestId: string, label: string) {
  await act(async () => byTestId(selectTestId)?.querySelector('button')?.click());
  const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
    node => node.textContent === label
  );
  if (!option) throw new Error(`no option ${label}`);
  await act(async () => option.click());
  await flush();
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
    expect(api.start).toHaveBeenCalledExactlyOnceWith({
      url: 'acme.io',
      packId: 'consumer-app-v1',
      packSource: 'default',
    });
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

  it("starts on the default panel and sends the picked panel as the user's choice", async () => {
    const { api } = fakeApi();
    await mount(<BobMain api={api} accountKey="a" />);
    await flush();
    await pickOption('bob-panel-select', 'Online shoppers panel');
    await start();
    expect(api.start).toHaveBeenCalledExactlyOnceWith({ url: 'acme.io', packId: 'ecommerce-v1', packSource: 'user' });
  });

  it("preselects the panel Bob suggests for the site and sends it as the router's", async () => {
    const { api } = fakeApi({
      classify: vi.fn<BobApi['classify']>(async () => ({
        ok: true,
        suggestion: { archetype: 'b2b-saas', suggestedPackId: 'panel-v2', confidence: 'high' },
      })),
    });
    await mount(<BobMain api={api} accountKey="a" />);
    await flush();
    await typeUrl('acme.io');
    await blurUrl();
    expect(api.classify).toHaveBeenCalledExactlyOnceWith({ url: 'acme.io' });
    expect(byTestId('bob-panel-suggested')).not.toBeNull();
    await act(async () => byTestId('bob-start-btn')?.click());
    await flush();
    expect(api.start).toHaveBeenCalledExactlyOnceWith({ url: 'acme.io', packId: 'panel-v2', packSource: 'router' });
  });

  it('offers a low-confidence suggestion instead of switching to it', async () => {
    const { api } = fakeApi({
      classify: vi.fn<BobApi['classify']>(async () => ({
        ok: true,
        suggestion: { archetype: 'news', suggestedPackId: 'news-commentary-v1', confidence: 'low' },
      })),
    });
    await mount(<BobMain api={api} accountKey="a" />);
    await flush();
    await typeUrl('acme.io');
    await blurUrl();
    expect(byTestId('bob-panel-offer')?.textContent).toContain('News and commentary readers panel');
    await act(async () => byTestId('bob-panel-offer-btn')?.click());
    await start('acme.io');
    expect(api.start).toHaveBeenCalledWith({ url: 'acme.io', packId: 'news-commentary-v1', packSource: 'router' });
  });

  it('hides a stale offer and rejects its Switch action after the address changes', async () => {
    const { api } = fakeApi({
      classify: vi.fn<BobApi['classify']>(async () => ({
        ok: true,
        suggestion: { archetype: 'news', suggestedPackId: 'news-commentary-v1', confidence: 'low' },
      })),
    });
    await mount(<BobMain api={api} accountKey="a" />);
    await typeUrl('acme.io');
    await blurUrl();
    const switchPanel = byTestId('bob-panel-offer-btn');
    expect(switchPanel).not.toBeNull();

    await act(async () => {
      inputValue(byTestId('bob-url-input') as HTMLInputElement, 'other.io');
      switchPanel?.click();
    });

    expect(byTestId('bob-panel-offer')).toBeNull();
    expect(byTestId('bob-panel-suggested')).toBeNull();
    await act(async () => byTestId('bob-start-btn')?.click());
    expect(api.start).toHaveBeenCalledExactlyOnceWith({
      url: 'other.io',
      packId: 'consumer-app-v1',
      packSource: 'default',
    });
  });

  it.each(['low', 'high'] as const)(
    'drops a selected %s confidence suggestion for a different address',
    async confidence => {
      const { api } = fakeApi({
        classify: vi.fn<BobApi['classify']>(async () => ({
          ok: true,
          suggestion: { archetype: 'news', suggestedPackId: 'news-commentary-v1', confidence },
        })),
      });
      await mount(<BobMain api={api} accountKey="a" />);
      await typeUrl('acme.io');
      await blurUrl();
      if (confidence === 'low') await act(async () => byTestId('bob-panel-offer-btn')?.click());
      expect(byTestId('bob-panel-suggested')).not.toBeNull();

      await start('other.io');

      expect(api.start).toHaveBeenCalledExactlyOnceWith({
        url: 'other.io',
        packId: 'consumer-app-v1',
        packSource: 'default',
      });
    }
  );

  it('lists a saved panel on the picker and prices its custom readers on the quota', async () => {
    const { api } = fakeApi({
      panels: vi.fn<BobApi['panels']>(async () => ({ ok: true, panels: [SAVED_PANEL] })),
    });
    await mount(<BobMain api={api} accountKey="a" />);
    await flush();
    await pickOption('bob-panel-select', 'Yours: Buyers');
    expect(api.quota).toHaveBeenLastCalledWith({ customReaders: true });
    await start();
    expect(api.start).toHaveBeenCalledWith({ url: 'acme.io', packId: PANEL_ID, packSource: 'user' });
  });

  it('creates, edits and deletes a panel', async () => {
    const created = { ...SAVED_PANEL, readers: ['esi', 'lukas', 'mira', 'tariq', 'hollis', 'iris'] };
    const { api } = fakeApi({
      savePanel: vi.fn<BobApi['savePanel']>(async request => ({
        ok: true,
        panel: { ...created, name: request.name, readers: request.readers },
      })),
    });
    await mount(<BobMain api={api} accountKey="a" />);
    await flush();
    await act(async () => byTestId('bob-tab-panels')?.click());
    expect(byTestId('bob-panels-empty')).not.toBeNull();

    await act(async () => byTestId('bob-panels-new-btn')?.click());
    await typeInto(byTestId('bob-panel-name-input') as HTMLInputElement, 'Buyers');
    await act(async () => byTestId('bob-panel-save-btn')?.click());
    await flush();
    expect(api.savePanel).toHaveBeenCalledWith({
      name: 'Buyers',
      basedOn: 'consumer-app-v1',
      readers: created.readers,
    });
    expect(byTestId(`bob-panel-row-${PANEL_ID}`)?.textContent).toContain('Buyers');

    await act(async () => byTestId(`bob-panel-edit-btn-${PANEL_ID}`)?.click());
    await act(async () => byTestId('bob-panel-reader-iris')?.click());
    await typeInto(byTestId('bob-panel-name-input') as HTMLInputElement, 'Buyers 2');
    await act(async () => byTestId('bob-panel-save-btn')?.click());
    await flush();
    expect(api.savePanel).toHaveBeenLastCalledWith({
      id: PANEL_ID,
      name: 'Buyers 2',
      basedOn: 'panel-v2',
      readers: ['esi', 'lukas', 'mira', 'tariq', 'hollis'],
    });
    expect(byTestId(`bob-panel-row-${PANEL_ID}`)?.textContent).toContain('Buyers 2');

    await act(async () => byTestId(`bob-panel-delete-btn-${PANEL_ID}`)?.click());
    await act(async () => byTestId(`bob-panel-delete-confirm-btn-${PANEL_ID}`)?.click());
    await flush();
    expect(api.deletePanel).toHaveBeenCalledWith({ id: PANEL_ID });
    expect(byTestId(`bob-panel-row-${PANEL_ID}`)).toBeNull();
  });

  it("shows a refused panel save in Bob's words next to the field it names", async () => {
    const { api } = fakeApi({
      savePanel: vi.fn<BobApi['savePanel']>(async () => ({
        ok: false,
        kind: 'failed',
        error: 'The panel has fields to fix.',
        fieldErrors: [{ field: 'name', message: 'must be one line' }],
      })),
    });
    await mount(<BobMain api={api} accountKey="a" />);
    await flush();
    await act(async () => byTestId('bob-tab-panels')?.click());
    await act(async () => byTestId('bob-panels-new-btn')?.click());
    await typeInto(byTestId('bob-panel-name-input') as HTMLInputElement, 'Buyers');
    await act(async () => byTestId('bob-panel-save-btn')?.click());
    await flush();
    expect(byTestId('bob-panel-save-error')?.textContent).toBe('The panel has fields to fix.');
    expect(byTestId('bob-panel-editor')?.textContent).toContain('must be one line');
  });

  it('creates, edits and deletes a reader, and drops it from the panels it was in', async () => {
    const saved = { id: READER_ID, copiedFrom: 'esi', name: 'Ezra', role: 'Nurse' };
    const { api } = fakeApi({
      panels: vi.fn<BobApi['panels']>(async () => ({ ok: true, panels: [SAVED_PANEL] })),
      saveReader: vi.fn<BobApi['saveReader']>(async request => ({
        ok: true,
        reader: { ...saved, ...('id' in request ? { name: request.fields.name ?? saved.name } : {}) },
      })),
      deleteReader: vi.fn<BobApi['deleteReader']>(async () => ({
        ok: true,
        panels: [{ id: PANEL_ID, name: 'Buyers' }],
      })),
    });
    await mount(<BobMain api={api} accountKey="a" />);
    await flush();
    await act(async () => byTestId('bob-tab-readers')?.click());
    await act(async () => byTestId('bob-readers-new-btn')?.click());
    await typeInto(byTestId('bob-reader-name-input') as HTMLInputElement, 'Ezra');
    await typeInto(byTestId('bob-reader-age-input') as HTMLInputElement, '40');
    await act(async () => byTestId('bob-reader-save-btn')?.click());
    await flush();
    expect(api.saveReader).toHaveBeenCalledWith({ copiedFrom: 'esi', fields: { name: 'Ezra', age: 40 } });
    expect(byTestId(`bob-reader-row-${READER_ID}`)?.textContent).toContain('Ezra');

    await act(async () => byTestId(`bob-reader-edit-btn-${READER_ID}`)?.click());
    await typeInto(byTestId('bob-reader-name-input') as HTMLInputElement, 'Ezra B');
    await act(async () => byTestId('bob-reader-save-btn')?.click());
    await flush();
    expect(api.saveReader).toHaveBeenLastCalledWith({ id: READER_ID, fields: { name: 'Ezra B', role: 'Nurse' } });
    expect(byTestId(`bob-reader-row-${READER_ID}`)?.textContent).toContain('Ezra B');

    await act(async () => byTestId(`bob-reader-delete-btn-${READER_ID}`)?.click());
    await act(async () => byTestId(`bob-reader-delete-confirm-btn-${READER_ID}`)?.click());
    await flush();
    expect(api.deleteReader).toHaveBeenCalledWith({ id: READER_ID });
    expect(byTestId(`bob-reader-row-${READER_ID}`)).toBeNull();
    expect(byTestId('bob-reader-delete-notice')?.textContent).toContain('Buyers');
    await act(async () => byTestId('bob-tab-panels')?.click());
    expect(byTestId(`bob-panel-row-${PANEL_ID}`)?.textContent).not.toContain('reader of yours');
  });

  it('reloads the panels and readers when the selected account changes', async () => {
    const switchPayer = setupPayerSwitch();
    const panels = vi
      .fn<BobApi['panels']>()
      .mockResolvedValueOnce({ ok: true, panels: [SAVED_PANEL] })
      .mockResolvedValue({ ok: true, panels: [] });
    const { api } = fakeApi({ panels });
    await mount(<BobMain api={api} accountKey="a" />);
    await flush();
    await act(async () => byTestId('bob-tab-panels')?.click());
    expect(byTestId(`bob-panel-row-${PANEL_ID}`)).not.toBeNull();

    await switchPayer();
    await flush();
    expect(panels).toHaveBeenCalledTimes(2);
    expect(api.readers).toHaveBeenCalledTimes(2);
    expect(byTestId(`bob-panel-row-${PANEL_ID}`)).toBeNull();
    expect(byTestId('bob-panels-empty')).not.toBeNull();
  });

  it('starts without the old custom panel while the new account is loading', async () => {
    const switchPayer = setupPayerSwitch();
    const { api } = fakeApi({
      panels: vi
        .fn<BobApi['panels']>()
        .mockResolvedValueOnce({ ok: true, panels: [SAVED_PANEL] })
        .mockImplementation(() => new Promise(() => {})),
    });
    await mount(<BobMain api={api} accountKey="a" />);
    await pickOption('bob-panel-select', 'Yours: Buyers');
    await typeUrl('acme.io');

    await switchPayer();
    expect(byTestId('bob-billing')?.textContent).toBe('Billed to Acme');
    await act(async () => byTestId('bob-start-btn')?.click());

    expect(api.start).toHaveBeenCalledExactlyOnceWith({
      url: 'acme.io',
      packId: 'consumer-app-v1',
      packSource: 'default',
    });
  });

  it('keeps a save finishing after an account switch out of the new account', async () => {
    const switchPayer = setupPayerSwitch();
    let finish!: (result: Awaited<ReturnType<BobApi['savePanel']>>) => void;
    const { api } = fakeApi({
      savePanel: vi.fn<BobApi['savePanel']>(() => new Promise(resolve => (finish = resolve))),
    });
    await mount(<BobMain api={api} accountKey="a" />);
    await act(async () => byTestId('bob-tab-panels')?.click());
    await act(async () => byTestId('bob-panels-new-btn')?.click());
    await typeInto(byTestId('bob-panel-name-input') as HTMLInputElement, 'Buyers');
    await act(async () => byTestId('bob-panel-save-btn')?.click());
    expect(api.savePanel).toHaveBeenCalledTimes(1);

    await switchPayer();
    expect(byTestId('bob-panel-editor')).toBeNull();
    await act(async () => finish({ ok: true, panel: SAVED_PANEL }));

    expect(byTestId(`bob-panel-row-${PANEL_ID}`)).toBeNull();
    expect(byTestId('bob-panels-empty')).not.toBeNull();
  });

  it('ignores a suggestion that arrives after the address changed', async () => {
    let answer!: (value: Awaited<ReturnType<BobApi['classify']>>) => void;
    const classify = vi.fn<BobApi['classify']>(() => new Promise(resolve => (answer = resolve)));
    const { api } = fakeApi({ classify });
    await mount(<BobMain api={api} accountKey="a" />);
    await flush();
    await typeUrl('acme.io');
    await blurUrl();
    await typeUrl('other.io');
    await act(async () =>
      answer({ ok: true, suggestion: { archetype: 'b2b-saas', suggestedPackId: 'panel-v2', confidence: 'high' } })
    );
    expect(byTestId('bob-panel-suggested')).toBeNull();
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

  it('offers no share on the Markdown fallback of a signed-in run, and keeps download', async () => {
    const row: BobHistoryRow = {
      kind: 'run',
      runId: RUN_ID,
      url: 'https://acme.io/pricing',
      createdAt: '2026-12-17T10:00:00.000Z',
      favorite: false,
      signedIn: true,
    };
    const { api } = fakeApi({
      history: vi.fn<BobApi['history']>(async () => ({ ok: true, page: { rows: [row], cursor: null } })),
      read: vi.fn<BobApi['read']>(async () => ({
        ok: true,
        run: run({ status: 'ok', reportMarkdown: 'Done.', signedIn: true }),
      })),
    });
    await mount(<BobMain api={api} accountKey="a" />);
    await flush();
    await act(async () => byTestId('bob-history-row-open-btn')?.click());
    expect(byTestId('bob-report-markdown')?.textContent).toContain('Done.');
    expect(byTestId('bob-report-signed-in-badge')).not.toBeNull();
    expect(byTestId('bob-report-share-btn')).toBeNull();
    expect(byTestId('bob-download-md-btn')).not.toBeNull();
  });

  it('keeps a newly settled signed-in report marked in history, with download and no share or compare picker', async () => {
    const { api } = fakeApi({
      read: vi.fn<BobApi['read']>(async () => ({
        ok: true,
        run: run({ status: 'ok', reportMarkdown: 'Done.', signedIn: true }),
      })),
    });
    await mount(<BobMain api={api} accountKey="a" />);
    await start();

    expect(byTestId('bob-history-row-signed-in')?.textContent).toBe('Signed in');
    expect(byTestId('bob-report-markdown')?.textContent).toContain('Done.');
    expect(byTestId('bob-report-signed-in-badge')).not.toBeNull();
    expect(byTestId('bob-report-share-btn')).toBeNull();
    expect(byTestId('bob-compare-with-btn')).toBeNull();
    expect(byTestId('bob-download-md-btn')).not.toBeNull();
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
    await act(async () => byTestId('bob-tab-panels')?.click());
    expect(byTestId('bob-tab-panels')?.getAttribute('aria-selected')).toBe('true');
    await clickRow(otherId, 'bob-history-row-open-btn');
    expect(byTestId('bob-tab-read')?.getAttribute('aria-selected')).toBe('true');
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
    await act(async () => byTestId('bob-tab-panels')?.click());
    expect(byTestId('bob-tab-panels')?.getAttribute('aria-selected')).toBe('true');
    await act(async () => byTestId('bob-history-row-open-btn')?.click());
    expect(byTestId('bob-tab-read')?.getAttribute('aria-selected')).toBe('true');
    expect(JSON.parse(window.localStorage.getItem('b4m.bob.openRun') ?? '{}')).toEqual({
      a: `compare:${comparisonId}`,
    });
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
