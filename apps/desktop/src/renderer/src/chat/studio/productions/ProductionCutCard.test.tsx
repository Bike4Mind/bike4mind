// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultStudioTimeline, type StudioTimeline } from '@bike4mind/common';
import type { ChatToolCall } from '@shared/chat';
import type { ProductionEditorState, ProductionRenderJob, ProductionsResult } from '@shared/productions';
import { assembledProductionId, ProductionCutCard, type CutApi } from './ProductionCutCard';

vi.mock('./TimelinePreview', () => ({
  default: ({ output }: { output: { aspectRatio: string } }) => (
    <div data-testid="production-preview" data-aspect={output.aspectRatio} />
  ),
}));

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

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ID = 'c'.repeat(24);
const CLIP = 'f'.repeat(24);
const NOW = '2026-12-10T10:00:00.000Z';
const ok = <T,>(value: T): ProductionsResult<T> => ({ ok: true, value });

const timeline = (): StudioTimeline => {
  const base = defaultStudioTimeline('ad_campaign');
  return {
    ...base,
    tracks: base.tracks.map(track =>
      track.kind === 'video'
        ? { ...track, clips: [{ id: 'v1', fileId: CLIP, startMs: 0, durationMs: 4000, trimStartMs: 0 }] }
        : track
    ) as StudioTimeline['tracks'],
  } as StudioTimeline;
};

const job = (overrides: Partial<ProductionRenderJob> = {}): ProductionRenderJob => ({
  id: 'j1',
  groupId: 'g1',
  state: 'succeeded',
  progress: null,
  output: { id: 'out-16x9', aspectRatio: '16:9', width: 1920, height: 1080 },
  errorMessage: null,
  fileId: 'e'.repeat(24),
  durationSeconds: 4,
  createdAt: NOW,
  ...overrides,
});

function fakeApi(jobs: ProductionRenderJob[] = []) {
  return {
    editor: vi.fn(async () =>
      ok({
        id: ID,
        title: 'Launch',
        template: 'ad_campaign',
        brief: {},
        brandKit: { colors: [], productFileIds: [], characters: [] },
        shots: [],
        timeline: timeline(),
        createdAt: NOW,
        updatedAt: NOW,
      } as unknown as ProductionEditorState)
    ),
    asset: vi.fn(async ({ fileId }: { fileId: string }) =>
      ok({ id: fileId, fileName: 'clip.mp4', mimeType: 'video/mp4', mediaKind: 'video' as const, url: 'b4m-media://x' })
    ),
    renders: vi.fn(async () => ok(jobs)),
    render: vi.fn(async () => ok([job({ id: 'j2', groupId: 'g2', state: 'pending', fileId: null })])),
    media: vi.fn(async () => ok({ url: 'b4m-media://media/productions-cache/x.mp4', mimeType: 'video/mp4' })),
    reveal: vi.fn(async () => ok(null)),
  } satisfies CutApi;
}

const assemble = (overrides: Partial<ChatToolCall> = {}): ChatToolCall => ({
  id: 'call-1',
  name: 'production_assemble',
  input: { compositionId: ID },
  status: 'done',
  preview: '{"durationSeconds":4}',
  ...overrides,
});

let root: Root | null = null;
let host: HTMLElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

async function render(api: CutApi, call = assemble()) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () =>
    root?.render(
      <CssVarsProvider>
        <ProductionCutCard call={call} api={api} />
      </CssVarsProvider>
    )
  );
  await act(async () => {});
}

const find = (testId: string) => document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);

describe('ProductionCutCard', () => {
  it('reads the production only from a successful assemble call', () => {
    expect(assembledProductionId(assemble())).toBe(ID);
    expect(assembledProductionId(assemble({ status: 'error' }))).toBeNull();
    expect(assembledProductionId(assemble({ preview: 'Error: no shot has a take yet' }))).toBeNull();
    expect(assembledProductionId(assemble({ name: 'production_storyboard' }))).toBeNull();
    expect(assembledProductionId(assemble({ input: { compositionId: '../etc' } }))).toBeNull();
  });

  it('plays the assembled cut with play, scrub and a size switch, then offers Export', async () => {
    const api = fakeApi();
    await render(api);
    expect(api.editor).toHaveBeenCalledWith({ id: ID });
    expect(find('production-preview')).not.toBeNull();
    expect(find('production-play-btn')?.getAttribute('aria-label')).toBe('Play');
    expect(find('production-play-btn')?.textContent).toBe('');
    expect(find('production-play-btn')?.querySelector('svg')).not.toBeNull();
    const exportSize = find('studio-production-output-out-16x9');
    expect(exportSize?.textContent).toBe('16:9');
    expect(exportSize?.getAttribute('aria-label')).toBe('Landscape 16:9 (1920x1080)');
    expect(exportSize?.getAttribute('aria-pressed')).toBe('true');
    expect(exportSize?.querySelector('[data-testid="aspect-glyph-16x9"]')).not.toBeNull();
    expect(find('production-seek-slider')).not.toBeNull();
    expect(find('production-preview-size-9x16')?.getAttribute('aria-label')).toBe('Vertical 9:16');
    expect(find('production-preview-size-9x16')?.querySelector('[data-testid="aspect-glyph-9x16"]')).not.toBeNull();
    expect(find('studio-production-export-btn')).not.toBeNull();
    await act(async () => find('production-preview-size-9x16')?.click());
    expect(find('production-preview')?.getAttribute('data-aspect')).toBe('9:16');
  });

  it('starts the export through the productions render API', async () => {
    const api = fakeApi();
    await render(api);
    await act(async () => find('studio-production-export-btn')?.click());
    expect(api.render).toHaveBeenCalledWith({ id: ID, outputIds: ['out-16x9', 'out-9x16', 'out-1x1'] });
  });

  it('shows a finished export in its folder', async () => {
    const api = fakeApi([job()]);
    await render(api);
    expect(find('studio-production-render-reveal-j1')?.getAttribute('aria-label')).toBe('Show in folder');
    expect(find('studio-production-render-reveal-j1')?.textContent).toBe('');
    expect(find('studio-production-render-state-succeeded')).toBeNull();
    expect(find('studio-production-render-j1')?.textContent).not.toContain('1920x1080');
    await act(async () => find('studio-production-render-reveal-j1')?.click());
    expect(api.reveal).toHaveBeenCalledWith({ fileId: 'e'.repeat(24) });
  });

  it('renders nothing for a failed assemble', async () => {
    const api = fakeApi();
    await render(api, assemble({ preview: 'Error: no shot has a take yet' }));
    expect(find('production-cut-card')).toBeNull();
    expect(api.editor).not.toHaveBeenCalled();
  });
});
