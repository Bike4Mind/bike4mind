// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BobFailure, BobFullRun, BobRecheck } from '@shared/bob';
import { BobReport, type BobReportApi } from './BobReport';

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

let root: Root | null = null;
let host: HTMLElement | null = null;
let created: string[] = [];
const revoke = vi.fn();

beforeEach(() => {
  created = [];
  revoke.mockClear();
  let n = 0;
  URL.createObjectURL = vi.fn(() => {
    const url = `blob:shot-${(n += 1)}`;
    created.push(url);
    return url;
  });
  URL.revokeObjectURL = revoke;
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

const check = (id: string, status = 'fail') => ({ id, tier: 't1', status, value: `${id} value`, evidence: 'seen' });

function fullRun(extra: Partial<BobFullRun> = {}): BobFullRun {
  return {
    _id: RUN_ID,
    url: 'https://acme.io',
    status: 'ok',
    report: {
      header: {
        url: 'https://acme.io',
        date: '2026-12-17',
        model: 'm',
        panel: {
          label: 'Shoppers',
          readers: [
            { id: 'p1', name: 'Ana' },
            { id: 'p2', name: 'Ben' },
          ],
        },
      },
      wouldAct: { yes: 1, conditional: 0, no: 1, of: 2 },
      personaCards: [
        {
          personaId: 'p1',
          read: { understood_offer: 'A tool.', liked: [], confused: [], would_act: 'yes', missing: [] },
        },
      ],
      failedPersonas: [],
      merge: {
        verdict_summary: 'Clear offer, hidden price.',
        findings: [
          {
            tag: 'blocker',
            title: 'No price',
            whereItBroke: 'Pricing',
            personas: ['p2'],
            evidence: 'visual',
            visual: { screenshot: 'desktop', area: 'top', what: 'a hero with no price' },
          },
        ],
        splits: [],
      },
      limits: [],
      machineRead: {
        kind: 'scanned',
        row: {
          site: 'https://acme.io',
          probed_at: '2026-12-17',
          scores: { total: { pct: 60 } },
          checks: [check('t1.robots'), check('t1.sitemap', 'warn'), check('t1.ok', 'pass')],
        },
        requests: 9,
      },
    },
    ...extra,
  };
}

const recheckOf = (checkId: string, state = 'pass'): BobRecheck => ({
  checkId,
  at: '2026-12-18T00:00:00Z',
  was: 'fail',
  state,
  value: 'robots.txt found',
  evidence: 'e',
});

function fakeApi(overrides: Partial<BobReportApi> = {}): BobReportApi {
  return {
    report: vi.fn<BobReportApi['report']>(async () => ({ ok: true, run: fullRun() })),
    rechecks: vi.fn<BobReportApi['rechecks']>(async () => ({ ok: true, rechecks: [] })),
    recheck: vi.fn<BobReportApi['recheck']>(async ({ checkId }) => ({ ok: true, recheck: recheckOf(checkId) })),
    screenshot: vi.fn<BobReportApi['screenshot']>(async () => ({
      ok: true,
      screenshot: { bytes: new Uint8Array([1, 2, 3]), mimeType: 'image/png' },
    })),
    publishReport: vi.fn<BobReportApi['publishReport']>(async () => ({
      ok: true,
      share: { url: 'https://app.example.com/p/u/u1/bob-report-c1', visibility: 'private', republished: false },
    })),
    downloadReport: vi.fn<BobReportApi['downloadReport']>(async () => ({ ok: true, saved: true })),
    ...overrides,
  };
}

async function recheckRefusedWith(failure: BobFailure) {
  const api = fakeApi({ recheck: vi.fn(async () => failure) });
  await mount(<BobReport runId={RUN_ID} signedIn={undefined} api={api} />);
  await flush();
  await act(async () => byTestId('bob-report-recheck-btn-t1.robots')?.click());
  await flush();
  return byTestId('bob-report-recheck-refused-t1.robots')?.textContent;
}

describe('BobReport', () => {
  it('draws a full report in the web order, with only the checks that need attention', async () => {
    await mount(<BobReport runId={RUN_ID} signedIn={undefined} api={fakeApi()} />);
    await flush();
    expect(byTestId('bob-report-verdict')?.textContent).toBe('Clear offer, hidden price.');
    const sections = [...document.querySelectorAll('section')].map(node => node.getAttribute('data-testid'));
    expect(sections).toEqual(['bob-report-panel', 'bob-report-findings', 'bob-report-machine']);
    expect(byTestId('bob-report-would-act')?.textContent).toContain('1 of 2 would act');
    expect(byTestId('bob-report-finding-0')?.textContent).toContain('Ben only');
    expect(byTestId('bob-report-check-t1.robots')).not.toBeNull();
    expect(byTestId('bob-report-check-t1.ok')).toBeNull();
  });

  it('falls back to the report markdown when the full shape is not readable', async () => {
    const api = fakeApi({
      report: vi.fn(async () => ({ ok: false as const, kind: 'failed' as const, error: 'Unknown shape.' })),
    });
    await mount(
      <BobReport runId={RUN_ID} signedIn={undefined} api={api} reportMarkdown={'## Report\n\n**Bold** finding'} />
    );
    await flush();
    const shown = byTestId('bob-report-markdown');
    expect(shown?.querySelector('h2')?.textContent).toBe('Report');
    expect(shown?.querySelector('strong')?.textContent).toBe('Bold');
  });

  it('shows a failed run in its own words, with an error and a retry when there is no markdown', async () => {
    const api = fakeApi({
      report: vi.fn(async () => ({
        ok: true as const,
        run: { _id: RUN_ID, url: 'https://acme.io', status: 'failed' as const, error: 'The site did not answer.' },
      })),
    });
    await mount(<BobReport runId={RUN_ID} signedIn={undefined} api={api} />);
    await flush();
    expect(byTestId('bob-report-failed')?.textContent).toContain('The site did not answer.');

    act(() => root?.unmount());
    const report = vi
      .fn<BobReportApi['report']>()
      .mockResolvedValueOnce({ ok: false, kind: 'failed', error: 'Reading the report timed out.' })
      .mockResolvedValue({ ok: true, run: fullRun() });
    await mount(<BobReport runId={RUN_ID} signedIn={undefined} api={fakeApi({ report })} />);
    await flush();
    expect(byTestId('bob-report-error')?.textContent).toContain('Reading the report timed out.');
    await act(async () => byTestId('bob-report-retry-btn')?.click());
    await flush();
    expect(byTestId('bob-report-verdict')).not.toBeNull();
  });

  it('loads a screenshot from main as an object URL and revokes it on unmount', async () => {
    const api = fakeApi();
    await mount(<BobReport runId={RUN_ID} signedIn={undefined} api={api} />);
    await flush();
    await flush();
    expect(api.screenshot).toHaveBeenCalledExactlyOnceWith({ runId: RUN_ID, view: 'desktop' });
    expect(byTestId('bob-report-shot-desktop')?.getAttribute('src')).toBe(created[0]);
    expect(revoke).not.toHaveBeenCalled();
    act(() => root?.unmount());
    root = null;
    expect(revoke).toHaveBeenCalledExactlyOnceWith(created[0]);
  });

  it('re-checks one check, keeps it pending until it settles, and shows the result inline', async () => {
    let settle: (value: Awaited<ReturnType<BobReportApi['recheck']>>) => void = () => {};
    const recheck = vi.fn<BobReportApi['recheck']>(() => new Promise(resolve => (settle = resolve)));
    await mount(<BobReport runId={RUN_ID} signedIn={undefined} api={fakeApi({ recheck })} />);
    await flush();
    await act(async () => byTestId('bob-report-recheck-btn-t1.robots')?.click());
    expect(recheck).toHaveBeenCalledExactlyOnceWith({ runId: RUN_ID, checkId: 't1.robots' });
    expect(byTestId('bob-report-recheck-pending-t1.robots')).not.toBeNull();
    expect(document.body.textContent).not.toMatch(/credit/i);
    await act(async () => settle({ ok: true, recheck: recheckOf('t1.robots') }));
    expect(byTestId('bob-report-recheck-pending-t1.robots')).toBeNull();
    expect(byTestId('bob-report-recheck-result-t1.robots')?.textContent).toContain('now pass');
  });

  it("shows each re-check refusal in Bob's words", async () => {
    expect(
      await recheckRefusedWith({
        ok: false,
        kind: 'refused',
        error: "This site's robots.txt asks Bob to wait 30 seconds between requests.",
        limit: 'crawl-delay',
        retryAfterMs: 30_000,
      })
    ).toBe("This site's robots.txt asks Bob to wait 30 seconds between requests. Try again in 30s.");
    act(() => root?.unmount());
    expect(
      await recheckRefusedWith({
        ok: false,
        kind: 'refused',
        error: 'A re-check on this run is already running.',
        limit: 'busy',
        retryAfterMs: 2_000,
      })
    ).toBe('A re-check on this run is already running. Try again in 2s.');
    act(() => root?.unmount());
    const cooldown = 'Re-check limit: this check was re-checked moments ago; try again in 25s.';
    expect(
      await recheckRefusedWith({ ok: false, kind: 'refused', error: cooldown, limit: 'cooldown', retryAfterMs: 25_000 })
    ).toBe(cooldown);
    act(() => root?.unmount());
    const window = 'Re-check limit: 10 re-checks in ten minutes is the limit; try again in 4 min.';
    expect(
      await recheckRefusedWith({ ok: false, kind: 'refused', error: window, limit: 'window', retryAfterMs: 240_000 })
    ).toBe(window);
    act(() => root?.unmount());
    const perRun = 'Re-check limit: this run already holds 50 re-checks; start a new run to read the site again.';
    expect(await recheckRefusedWith({ ok: false, kind: 'refused', error: perRun, limit: 'per-run' })).toBe(perRun);
    act(() => root?.unmount());
    const browser =
      "This check loads the page in a real browser, which only a full run does, so it can't be re-checked on its own.";
    expect(await recheckRefusedWith({ ok: false, kind: 'refused', error: browser })).toBe(browser);
  });

  it('keeps an inline re-check that finishes before the history load', async () => {
    let settleHistory: (value: Awaited<ReturnType<BobReportApi['rechecks']>>) => void = () => {};
    const rechecks = vi.fn<BobReportApi['rechecks']>(() => new Promise(resolve => (settleHistory = resolve)));
    const api = fakeApi({ rechecks });
    await mount(<BobReport runId={RUN_ID} signedIn={undefined} api={api} />);
    await flush();
    await act(async () => byTestId('bob-report-recheck-btn-t1.robots')?.click());
    await flush();
    expect(byTestId('bob-report-recheck-result-t1.robots')?.textContent).toContain('now pass');
    await act(async () => settleHistory({ ok: true, rechecks: [recheckOf('t1.robots', 'fail')] }));
    expect(byTestId('bob-report-recheck-result-t1.robots')?.textContent).toContain('now pass');
    expect(byTestId('bob-report-check-fixes-btn')).toBeNull();
  });

  it('lets an inline re-check replace an older history entry', async () => {
    const api = fakeApi({
      rechecks: vi.fn(async () => ({ ok: true as const, rechecks: [recheckOf('t1.robots', 'fail')] })),
    });
    await mount(<BobReport runId={RUN_ID} signedIn={undefined} api={api} />);
    await flush();
    expect(byTestId('bob-report-check-fixes-btn')).not.toBeNull();
    await act(async () => byTestId('bob-report-recheck-btn-t1.robots')?.click());
    await flush();
    expect(byTestId('bob-report-recheck-result-t1.robots')?.textContent).toContain('now pass');
    expect(byTestId('bob-report-check-fixes-btn')).toBeNull();
  });

  it('publishes the report, shows its visibility, copies and opens the link through main', async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const openExternal = vi.fn(async () => undefined);
    vi.stubGlobal('b4m', { shell: { openExternal } });
    const api = fakeApi();
    await mount(<BobReport runId={RUN_ID} signedIn={undefined} api={api} />);
    await flush();
    await act(async () => byTestId('bob-report-share-btn')?.click());
    await flush();
    expect(api.publishReport).toHaveBeenCalledExactlyOnceWith(RUN_ID);
    expect(byTestId('bob-report-share-visibility')?.textContent).toBe('Private');
    expect(byTestId('bob-report-share-btn')?.textContent).toBe('Refresh web copy');
    await act(async () => byTestId('bob-report-share-copy-btn')?.click());
    await flush();
    expect(writeText).toHaveBeenCalledWith('https://app.example.com/p/u/u1/bob-report-c1');
    expect(byTestId('bob-report-share-copied')?.textContent).toBe('Link copied');
    const open = byTestId('bob-report-share-open');
    expect(open?.getAttribute('target')).toBeNull();
    await act(async () => open?.click());
    expect(openExternal).toHaveBeenCalledWith('https://app.example.com/p/u/u1/bob-report-c1');
    vi.unstubAllGlobals();
  });

  it('says when Bob republished a gone copy', async () => {
    const api = fakeApi({
      publishReport: vi.fn(async () => ({
        ok: true as const,
        share: { url: 'https://app.example.com/p/o/o1/r', visibility: 'organization' as const, republished: true },
      })),
    });
    await mount(<BobReport runId={RUN_ID} signedIn={undefined} api={api} />);
    await flush();
    await act(async () => byTestId('bob-report-share-btn')?.click());
    await flush();
    expect(byTestId('bob-report-share-visibility')?.textContent).toBe('Organization');
    expect(byTestId('bob-report-share-republished')).not.toBeNull();
  });

  it("shows a publish refusal in Bob's words", async () => {
    const line = 'This report has no published copy to publish again.';
    const api = fakeApi({
      publishReport: vi.fn(async () => ({ ok: false as const, kind: 'refused' as const, error: line })),
    });
    await mount(<BobReport runId={RUN_ID} signedIn={undefined} api={api} />);
    await flush();
    await act(async () => byTestId('bob-report-share-btn')?.click());
    await flush();
    expect(byTestId('bob-report-share-refused')?.textContent).toBe(line);
    expect(byTestId('bob-report-share-copy-btn')).toBeNull();
  });

  it('downloads the Markdown through main, and says nothing when the dialog is cancelled', async () => {
    const downloadReport = vi
      .fn<BobReportApi['downloadReport']>()
      .mockResolvedValueOnce({ ok: true, saved: false })
      .mockResolvedValueOnce({ ok: true, saved: true });
    await mount(<BobReport runId={RUN_ID} signedIn={undefined} api={fakeApi({ downloadReport })} />);
    await flush();
    await act(async () => byTestId('bob-download-md-btn')?.click());
    await flush();
    expect(downloadReport).toHaveBeenCalledWith(RUN_ID);
    expect(byTestId('bob-download-saved')).toBeNull();
    await act(async () => byTestId('bob-download-md-btn')?.click());
    await flush();
    expect(byTestId('bob-download-saved')?.textContent).toBe('Saved');
  });

  it('renders the actions into the given target instead of above the title', async () => {
    const target = document.createElement('div');
    document.body.appendChild(target);
    await mount(<BobReport runId={RUN_ID} signedIn={undefined} api={fakeApi()} actionsTarget={target} />);
    await flush();
    const actions = byTestId('bob-report-actions');
    expect(actions).not.toBeNull();
    expect(target.contains(actions)).toBe(true);
    expect(byTestId('bob-report')?.contains(actions)).toBe(false);
    expect(target.querySelector('[data-testid="bob-download-md-btn"]')).not.toBeNull();
    target.remove();
  });

  it('keeps the actions inline above the title when there is no target', async () => {
    await mount(<BobReport runId={RUN_ID} signedIn={undefined} api={fakeApi()} />);
    await flush();
    expect(byTestId('bob-report')?.contains(byTestId('bob-report-actions'))).toBe(true);
  });

  it('offers no share or download on a run that did not finish', async () => {
    const api = fakeApi({
      report: vi.fn(async () => ({
        ok: true as const,
        run: { _id: RUN_ID, url: 'https://acme.io', status: 'failed' as const, error: 'No answer.' },
      })),
    });
    await mount(<BobReport runId={RUN_ID} signedIn={undefined} api={api} />);
    await flush();
    expect(byTestId('bob-report-actions')).toBeNull();
  });

  it('checks every fix under one batch id', async () => {
    const api = fakeApi();
    await mount(<BobReport runId={RUN_ID} signedIn={undefined} api={api} />);
    await flush();
    await act(async () => byTestId('bob-report-check-fixes-btn')?.click());
    await flush();
    const calls = vi.mocked(api.recheck).mock.calls.map(call => call[0]);
    expect(calls.map(call => call.checkId)).toEqual(['t1.robots', 't1.sitemap']);
    expect(calls[0].batchId).toMatch(/^[0-9a-f-]{36}$/);
    expect(calls[1].batchId).toBe(calls[0].batchId);
    expect(byTestId('bob-report-batch-note')?.textContent).toBe('Re-checked 2 of 2.');
  });

  it.each([
    { hint: undefined, full: true },
    { hint: true, full: undefined },
  ])('protects a signed-in report when either response marks it ($hint, $full)', async ({ hint, full }) => {
    const api = fakeApi({ report: vi.fn(async () => ({ ok: true as const, run: fullRun({ signedIn: full }) })) });
    await mount(<BobReport runId={RUN_ID} signedIn={hint} api={api} />);
    await flush();
    expect(byTestId('bob-report-signed-in-badge')?.textContent).toBe('Read signed in');
    expect(byTestId('bob-report-share')).toBeNull();
    expect(byTestId('bob-report-recheck-btn-t1.robots')).toBeNull();
    expect(byTestId('bob-report-check-fixes-btn')).toBeNull();
    expect(api.rechecks).not.toHaveBeenCalled();
    expect(byTestId('bob-download-md-btn')).not.toBeNull();
  });

  it('marks the markdown fallback of a signed-in run and offers no share', async () => {
    const api = fakeApi({
      report: vi.fn(async () => ({ ok: false as const, kind: 'failed' as const, error: 'Unknown shape.' })),
    });
    await mount(<BobReport runId={RUN_ID} api={api} reportMarkdown="## Report" signedIn />);
    await flush();
    expect(byTestId('bob-report-signed-in-badge')?.textContent).toBe('Read signed in');
    expect(byTestId('bob-report-share')).toBeNull();
    expect(byTestId('bob-download-md-btn')).not.toBeNull();
  });

  it('offers no re-check on the machine read of a failed signed-in run', async () => {
    const machineRead = fullRun().report?.machineRead;
    const failed = (signedIn: boolean) =>
      fakeApi({
        report: vi.fn(async () => ({
          ok: true as const,
          run: {
            _id: RUN_ID,
            url: 'https://acme.io',
            status: 'failed' as const,
            error: 'No answer.',
            machineRead,
            signedIn,
          },
        })),
      });
    await mount(<BobReport runId={RUN_ID} signedIn={undefined} api={failed(true)} />);
    await flush();
    expect(byTestId('bob-report-check-t1.robots')).not.toBeNull();
    expect(byTestId('bob-report-recheck-btn-t1.robots')).toBeNull();
    expect(byTestId('bob-report-check-fixes-btn')).toBeNull();
    expect(byTestId('bob-report-actions')).toBeNull();

    act(() => root?.unmount());
    await mount(<BobReport runId={RUN_ID} signedIn={undefined} api={failed(false)} />);
    await flush();
    expect(byTestId('bob-report-recheck-btn-t1.robots')).not.toBeNull();
  });

  it('keeps the badge off and the actions on for an ordinary run', async () => {
    await mount(<BobReport runId={RUN_ID} signedIn={undefined} api={fakeApi()} />);
    await flush();
    expect(byTestId('bob-report-signed-in-badge')).toBeNull();
    expect(byTestId('bob-report-share')).not.toBeNull();
    expect(byTestId('bob-report-recheck-btn-t1.robots')).not.toBeNull();
  });
});
