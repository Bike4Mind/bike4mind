// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProductionLocalExportEvent, ProductionRenderJob, ProductionsResult } from '@shared/productions';
import { REVEAL_LABEL } from '../../ImageContextMenu';
import { ExportPanel, type ExportApi } from './ProductionExport';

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

const ID = 'c'.repeat(24);
const EXPORT = `export_${'1'.repeat(32)}`;
const ref = { id: ID, exportId: EXPORT };
const ok = <T,>(value: T): ProductionsResult<T> => ({ ok: true, value });

const detail = {
  id: ID,
  outputs: [{ id: 'o1', aspectRatio: '16:9' as const, width: 1920, height: 1080 }],
  videoTracks: [
    {
      id: 'v1',
      enabled: true,
      clips: [{ id: 'a', label: 'Hero shot', startMs: 0, durationMs: 4_000, localOnly: true }],
    },
  ],
  localOnlyClips: ['Hero shot'],
};

const job = (overrides: Partial<ProductionRenderJob> = {}): ProductionRenderJob => ({
  id: EXPORT,
  groupId: `export_${'2'.repeat(32)}`,
  state: 'succeeded',
  progress: 1,
  output: detail.outputs[0],
  errorMessage: null,
  local: { url: 'b4m-production-media://media/x' },
  fileId: null,
  durationSeconds: 4,
  createdAt: '2026-12-28T10:00:00.000Z',
  ...overrides,
});

function fakeApi(jobs: ProductionRenderJob[] = []) {
  let push: (event: ProductionLocalExportEvent) => void = () => {};
  const api = {
    renders: vi.fn(async () => ok(jobs)),
    render: vi.fn(async () => ok([job({ state: 'pending', progress: null, local: { url: null } })])),
    media: vi.fn(async () => ok({ url: 'x', mimeType: 'video/mp4' })),
    cancelLocalExport: vi.fn(async () => ok(null)),
    revealLocalExport: vi.fn(async (): Promise<ProductionsResult<null>> => ok(null)),
    saveLocalExport: vi.fn(async () => ok(true)),
    onLocalExportChanged: vi.fn((listener: typeof push) => {
      push = listener;
      return () => {};
    }),
  } satisfies ExportApi;
  return { api, push: (changed: ProductionRenderJob) => push({ id: ID, job: changed }) };
}

let root: Root | null = null;
let host: HTMLElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

async function mount(api: ExportApi, overrides: Partial<Parameters<typeof ExportPanel>[0]['detail']> = {}) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () =>
    root?.render(
      <CssVarsProvider>
        <ExportPanel api={api} detail={{ ...detail, ...overrides }} disabled={false} />
      </CssVarsProvider>
    )
  );
}

const find = (testId: string) => document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
const click = (testId: string) => act(async () => find(testId)?.click());
const exportButton = () => document.querySelector<HTMLButtonElement>('button[aria-label^="Export"]');

describe('ExportPanel with media kept on this computer', () => {
  it('exports for free, follows the pushed progress and can be cancelled', async () => {
    const { api, push } = fakeApi();
    await mount(api);
    expect(find('studio-production-export-cost')?.textContent).toBe(
      'Made on this computer. Free, and nothing is uploaded.'
    );
    api.renders.mockResolvedValue(ok([job({ state: 'pending', progress: null, local: { url: null } })]));
    await act(async () => exportButton()?.click());
    expect(api.render).toHaveBeenCalledWith({ id: ID, outputIds: ['o1'], local: true });
    await act(async () => push(job({ state: 'running', progress: 0.4, local: { url: null } })));
    expect(find(`studio-production-render-${EXPORT}`)?.textContent).toContain('40%');
    await click(`studio-production-render-cancel-${EXPORT}`);
    expect(api.cancelLocalExport).toHaveBeenCalledWith(ref);
    await act(async () => push(job()));
    expect(find(`studio-production-render-cancel-${EXPORT}`)).toBeNull();
    expect(find(`studio-production-render-play-${EXPORT}`)).not.toBeNull();
  });

  it('shows an export from another window even if the current list read predates it', async () => {
    const { api, push } = fakeApi();
    let resolveList: (jobs: ProductionsResult<ProductionRenderJob[]>) => void = () => {
      throw new Error('The export list was not requested');
    };
    api.renders.mockImplementationOnce(() => new Promise(resolve => (resolveList = resolve)));
    await mount(api);

    await act(async () => push(job({ state: 'running', progress: 0.4, local: { url: null } })));
    await act(async () => resolveList(ok([])));

    expect(find(`studio-production-render-${EXPORT}`)?.textContent).toContain('40%');
    expect(find(`studio-production-render-cancel-${EXPORT}`)).not.toBeNull();
  });

  it('can export a cut that has local audio and no video clips', async () => {
    const { api } = fakeApi();
    await mount(api, { videoTracks: [], localOnlyClips: ['Voiceover'] });
    expect(exportButton()?.disabled).toBe(false);
    await act(async () => exportButton()?.click());
    expect(api.render).toHaveBeenCalledWith({ id: ID, outputIds: ['o1'], local: true });
  });

  it('plays, shows and saves a finished export', async () => {
    const { api } = fakeApi([job()]);
    await mount(api);
    await click(`studio-production-render-play-${EXPORT}`);
    expect(find('studio-production-render-video')?.getAttribute('src')).toBe('b4m-production-media://media/x');
    expect(find(`studio-production-render-reveal-${EXPORT}`)?.textContent).toBe(REVEAL_LABEL);
    await click(`studio-production-render-reveal-${EXPORT}`);
    expect(api.revealLocalExport).toHaveBeenCalledWith(ref);
    await click(`studio-production-render-save-${EXPORT}`);
    expect(api.saveLocalExport).toHaveBeenCalledWith(ref);
    expect(find(`studio-production-render-note-${EXPORT}`)?.textContent).toBe('Copy saved.');
    expect(api.media).not.toHaveBeenCalled();
  });

  it('says when a finished file was deleted and offers no actions on it', async () => {
    await mount(fakeApi([job({ local: { url: null } })]).api);
    expect(find(`studio-production-render-problem-${EXPORT}`)?.textContent).toMatch(/no longer on this computer/);
    expect(find(`studio-production-render-play-${EXPORT}`)).toBeNull();
  });

  it('names the clips missing from this computer and blocks the export', async () => {
    await mount(fakeApi().api, { missingLocalClips: ['Hero shot', 'Voiceover'] });
    expect(find('studio-production-export-missing')?.textContent).toBe(
      'Not on this computer: Hero shot, Voiceover. Export from the computer that made them, or generate them again here.'
    );
    expect(exportButton()?.disabled).toBe(true);
  });

  it('keeps the billed wording and request for a Library-only timeline', async () => {
    const { api } = fakeApi();
    await mount(api, { localOnlyClips: [] });
    expect(find('studio-production-export-cost')?.textContent).toMatch(/^Billed per second/);
    await act(async () => exportButton()?.click());
    expect(api.render).toHaveBeenCalledWith({ id: ID, outputIds: ['o1'] });
  });
});
