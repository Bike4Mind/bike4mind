// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultStudioTimeline } from '@bike4mind/common';
import type {
  ProductionContextAdded,
  ProductionDetail,
  ProductionEditorState,
  ProductionRenderJob,
  ProductionsApi,
  ProductionsEditingApi,
  ProductionsResult,
} from '@shared/productions';
import { nextPollDelay, RENDER_POLL } from './renderPolling';
import { addCaptionClip } from './timelineEdits';
import { FIELD_AUTOSAVE_DELAY_MS } from './useFieldAutosave';
import { StudioProductions } from './StudioProductions';

vi.mock('./DirectPanel', () => ({
  DirectPanel: ({
    sessionId,
    starting,
    onRunningChange,
    onProductionChanged,
    onNewDirection,
    onClose,
  }: {
    sessionId: string;
    starting?: boolean;
    onRunningChange: (running: boolean) => void;
    onProductionChanged: () => void;
    onNewDirection?: () => void;
    onClose: () => void;
  }) => (
    <div data-testid="studio-production-direct-panel" data-session={sessionId} data-starting={String(!!starting)}>
      <button data-testid="fake-direct-close" onClick={() => onClose()} />
      <button data-testid="fake-direct-new" onClick={() => onNewDirection?.()} />
      <button data-testid="fake-direct-run" onClick={() => onRunningChange(true)} />
      <button
        data-testid="fake-direct-finish"
        onClick={() => {
          onRunningChange(false);
          onProductionChanged();
        }}
      />
    </div>
  ),
}));

const noSample = vi.hoisted(() => new Set<string>());
vi.mock('./templateSamples', () => ({
  templateSample: (id: string) => (noSample.has(id) ? {} : { video: `${id}.mp4`, poster: `${id}.jpg` }),
}));

// jsdom ships no matchMedia, and Joy's colour-scheme provider asks for one on mount.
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
const FILE = 'f'.repeat(24);
const TAKE2 = 'e'.repeat(24);
const NOW = '2026-11-20T10:00:00.000Z';

const ok = <T,>(value: T): ProductionsResult<T> => ({ ok: true, value });

const detail = (overrides: Partial<ProductionDetail> = {}): ProductionDetail => ({
  id: ID,
  title: 'Launch',
  template: 'ad_campaign',
  updatedAt: NOW,
  durationMs: 15_000,
  outputs: [
    { id: 'o1', aspectRatio: '16:9', width: 1920, height: 1080 },
    { id: 'o2', aspectRatio: '9:16', width: 1080, height: 1920 },
  ],
  videoTracks: [
    {
      id: 'v1',
      enabled: true,
      clips: [
        { id: 'a', label: 'Hero shot', startMs: 0, durationMs: 4_000 },
        { id: 'b', label: 'Clip 2', startMs: 4_000, durationMs: 2_000 },
      ],
    },
  ],
  otherClipCount: 0,
  localOnlyClips: [],
  brief: {},
  brandKit: { colors: [], productFileIds: [], characters: [] },
  ...overrides,
});

const job = (overrides: Partial<ProductionRenderJob> = {}): ProductionRenderJob => ({
  id: 'j1',
  groupId: 'g1',
  state: 'running',
  progress: 0.5,
  output: { id: 'o1', aspectRatio: '16:9', width: 1920, height: 1080 },
  errorMessage: null,
  fileId: null,
  durationSeconds: null,
  createdAt: NOW,
  ...overrides,
});

const editorState = (overrides: Partial<ProductionEditorState> = {}): ProductionEditorState => ({
  id: ID,
  title: 'Launch',
  template: 'ad_campaign',
  brief: {},
  brandKit: { colors: [], productFileIds: [], characters: [] },
  shots: [{ id: 's1', title: 'Hero shot', prompt: 'A can on ice', fileIds: [FILE, TAKE2], chosenFileId: FILE }],
  timeline: defaultStudioTimeline('ad_campaign'),
  createdAt: NOW,
  updatedAt: NOW,
  ...overrides,
});

type FullApi = ProductionsApi & ProductionsEditingApi;

function fakeApi(overrides: Partial<{ [K in keyof FullApi]: ReturnType<typeof vi.fn> }> = {}) {
  return {
    list: vi.fn(async () =>
      ok({ items: [{ id: ID, title: 'Launch', template: 'ad_campaign' as const, updatedAt: NOW }], nextSkip: null })
    ),
    get: vi.fn(async () => ok(detail())),
    create: vi.fn(async ({ title, template }: { title: string; template: ProductionDetail['template'] }) =>
      ok(detail({ id: 'd'.repeat(24), title, template }))
    ),
    remove: vi.fn(async ({ id }: { id: string }) => ok({ id })),
    poster: vi.fn(async () => ok<{ url: string; mimeType: string } | null>(null)),
    rename: vi.fn(async ({ title }: { title: string }) => ok(detail({ title }))),
    reorder: vi.fn(async () => ok(detail())),
    renders: vi.fn(async () => ok<ProductionRenderJob[]>([])),
    render: vi.fn(async () => ok([job({ id: 'j2', groupId: 'g2', state: 'pending', progress: null })])),
    media: vi.fn(async () => ok({ url: 'b4m-media://productions-cache/x.mp4', mimeType: 'video/mp4' })),
    updateBrief: vi.fn(async ({ brief }: { brief: ProductionDetail['brief'] }) => ok(detail({ brief }))),
    updateBrandKit: vi.fn(async ({ brandKit }: { brandKit: ProductionDetail['brandKit'] }) => ok(detail({ brandKit }))),
    libraryImages: vi.fn(async () => ok([{ id: FILE, fileName: 'logo.png', createdAt: NOW }])),
    image: vi.fn(async () => ok({ url: 'b4m-media://productions-cache/i.png', mimeType: 'image/png' })),
    editor: vi.fn(async () => ok(editorState())),
    saveTimeline: vi.fn(async ({ timeline }: { timeline: ProductionEditorState['timeline'] }) =>
      ok(editorState({ timeline }))
    ),
    saveShots: vi.fn(async ({ shots }: { shots: ProductionEditorState['shots'] }) => ok(editorState({ shots }))),
    action: vi.fn(async () => ok({ status: 'done' as const })),
    variation: vi.fn(async () => ok(detail({ id: 'd'.repeat(24), title: 'Launch (new hook)' }))),
    asset: vi.fn(async ({ fileId }: { fileId: string }) =>
      ok({
        id: fileId,
        fileName: `${fileId.slice(0, 4)}.png`,
        mimeType: 'image/png',
        mediaKind: 'image' as const,
        url: `b4m-media://productions-cache/${fileId}.png`,
      })
    ),
    speechScript: vi.fn(async () => ok(null)),
    ...overrides,
  };
}

let root: Root | null = null;
let host: HTMLElement | null = null;

beforeEach(() => {
  (window as unknown as { b4m: unknown }).b4m = {
    auth: { getState: async () => null, onStateChanged: () => () => undefined },
  };
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  vi.useRealTimers();
});

async function mount(api: ReturnType<typeof fakeApi>) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () =>
    root?.render(
      <CssVarsProvider>
        <StudioProductions api={api as unknown as FullApi} />
      </CssVarsProvider>
    )
  );
}

const find = (testId: string) => document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
const el = (testId: string) => {
  const found = find(testId);
  if (!found) throw new Error(`no ${testId}`);
  return found;
};
const flush = () => act(async () => {});

async function typeInto(input: HTMLInputElement, value: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set;
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function openProduction(api: ReturnType<typeof fakeApi>) {
  await mount(api);
  await act(async () => el(`studio-productions-row-${ID}`).click());
  await flush();
}

describe('Direct on the production page', () => {
  const directState = {
    session: null,
    brief: 'A shoe ad',
    template: 'ad_campaign' as const,
    durationMs: 15_000,
    steps: {},
    pricing: { imageCredits: 10, videoModelIds: null, musicModelIds: null },
  };

  async function mountDirected(
    api: ReturnType<typeof fakeApi>,
    onDirected = vi.fn(),
    session: { sessionId: string; title: string } | null = null,
    directedSessions?: ReadonlyMap<string, string>
  ) {
    (window as unknown as { b4m: Record<string, unknown> }).b4m.productionDirect = {
      state: vi.fn(async () => ok({ ...directState, session })),
      start: vi.fn(async () => ok({ sessionId: 'directed', prompt: 'Direct this production: A shoe ad' })),
      save: vi.fn(async () => ok(null)),
    };
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () =>
      root?.render(
        <CssVarsProvider>
          <StudioProductions
            api={api as unknown as FullApi}
            onDirected={onDirected}
            directedSessions={directedSessions}
          />
        </CssVarsProvider>
      )
    );
    await act(async () => el(`studio-productions-row-${ID}`).click());
    await flush();
    return onDirected;
  }

  it('stays on the production with the directed chat beside the editor', async () => {
    const api = fakeApi();
    const onDirected = await mountDirected(api);
    await act(async () => el('studio-production-direct-btn').click());
    await act(async () => el('studio-production-direct-submit-btn').click());
    await flush();
    expect(onDirected).toHaveBeenCalledWith('directed', 'Direct this production: A shoe ad');
    expect(find('studio-production-editor')).not.toBeNull();
    expect(el('studio-production-direct-panel').getAttribute('data-session')).toBe('directed');
  });

  it('tells the directed chat its first message is on its way until the send settles', async () => {
    let settle: () => void = () => undefined;
    const sent = new Promise<void>(resolve => (settle = resolve));
    await mountDirected(fakeApi(), vi.fn().mockReturnValue(sent));
    await act(async () => el('studio-production-direct-btn').click());
    await act(async () => el('studio-production-direct-submit-btn').click());
    await flush();
    expect(el('studio-production-direct-panel').dataset.starting).toBe('true');
    await act(async () => settle());
    expect(el('studio-production-direct-panel').dataset.starting).toBe('false');
  });

  it('opens the directed session beside the editor with no dialog when one exists', async () => {
    const api = fakeApi();
    const onDirected = await mountDirected(api, vi.fn(), { sessionId: 'live', title: 'Direct: shoe' });
    await act(async () => el('studio-production-direct-btn').click());
    await flush();
    expect(find('studio-production-direct-dialog')).toBeNull();
    expect(onDirected).toHaveBeenCalledWith('live', undefined);
    expect(el('studio-production-direct-panel').getAttribute('data-session')).toBe('live');
  });

  it('opens with the Direct chat showing when the production already has one, and stays closed once closed', async () => {
    const api = fakeApi();
    const onDirected = await mountDirected(
      api,
      vi.fn(),
      { sessionId: 'live', title: 'Direct: shoe' },
      new Map([[ID, 'live']])
    );
    expect(find('studio-production-editor')).not.toBeNull();
    expect(el('studio-production-direct-panel').getAttribute('data-session')).toBe('live');
    expect(onDirected).not.toHaveBeenCalled();
    await act(async () => el('fake-direct-close').click());
    await flush();
    expect(find('studio-production-direct-panel')).toBeNull();
    expect(find('studio-production-editor')).not.toBeNull();
  });

  it('keeps the panel closed on load when the production has no Direct chat', async () => {
    const api = fakeApi();
    await mountDirected(api, vi.fn(), null, new Map([['d'.repeat(24), 'other']]));
    expect(find('studio-production-editor')).not.toBeNull();
    expect(find('studio-production-direct-panel')).toBeNull();
  });

  it('opens the Direct dialog when no session is directing the production', async () => {
    const api = fakeApi();
    const onDirected = await mountDirected(api);
    await act(async () => el('studio-production-direct-btn').click());
    expect(find('studio-production-direct-dialog')).not.toBeNull();
    expect(onDirected).not.toHaveBeenCalled();
    expect(find('studio-production-direct-panel')).toBeNull();
  });

  it('waits for a Brief attachment before letting Direct open', async () => {
    let finish: (result: ProductionsResult<ProductionContextAdded>) => void = () => undefined;
    const addContext = vi.fn(() => new Promise(resolve => (finish = resolve)));
    await mountDirected(fakeApi({ addContext }));
    await act(async () => el('production-stage-tab-brief').click());
    await act(async () => el('production-brief-context-add-btn').click());
    expect(addContext).toHaveBeenCalledOnce();
    expect((el('studio-production-direct-btn') as HTMLButtonElement).disabled).toBe(true);

    await act(async () =>
      finish(ok({ files: [{ fileId: FILE, name: 'notes.txt', image: false }], folder: null, skipped: [] }))
    );
    await act(async () => el('studio-production-direct-btn').click());
    expect(find('studio-production-direct-dialog')).not.toBeNull();
  });

  it('keeps the Project details row and its results when an import reloads the editor', async () => {
    const projectScan = vi.fn(async () =>
      ok({ name: 'Shoe', copy: [], colors: [], logoName: 'l.png', hasPage: false })
    );
    (window as unknown as { b4m: Record<string, unknown> }).b4m.productions = {
      image: vi.fn(async () => ok(null)),
      addContext: vi.fn(async () => ok(null)),
      linkedFolder: vi.fn(async () => ok('/work/shoe')),
      projectScan,
      importProject: vi.fn(async () => ok({ screenFileIds: [], logoFileId: FILE, skipped: [], detail: detail() })),
    };
    await mountDirected(fakeApi());
    await act(async () => el('studio-production-direct-btn').click());
    await flush();
    await act(async () => el('studio-production-project-toggle-btn').click());
    await act(async () => el('studio-production-project-apply-btn').click());
    await flush();
    expect(el('studio-production-project-toggle-btn').getAttribute('aria-expanded')).toBe('true');
    expect(el('studio-production-project-outcome').textContent).toBe('Logo added to the brand kit.');
    expect(projectScan).toHaveBeenCalledTimes(1);
  });

  it('starts a new direction from the panel through the Direct dialog', async () => {
    const api = fakeApi();
    const onDirected = await mountDirected(api, vi.fn(), { sessionId: 'live', title: 'Direct: shoe' });
    await act(async () => el('studio-production-direct-btn').click());
    await flush();
    await act(async () => el('fake-direct-new').click());
    await flush();
    expect(find('studio-production-direct-dialog')).not.toBeNull();
    await act(async () => el('studio-production-direct-submit-btn').click());
    await flush();
    expect(onDirected).toHaveBeenLastCalledWith('directed', 'Direct this production: A shoe ad');
    expect(el('studio-production-direct-panel').getAttribute('data-session')).toBe('directed');
  });

  it('reopens the running directed session from the editor when its panel is closed', async () => {
    const api = fakeApi();
    const onDirected = vi.fn();
    (window as unknown as { b4m: Record<string, unknown> }).b4m.productionDirect = {
      state: vi.fn(async () => ok({ ...directState, session: { sessionId: 'live', title: 'Direct: shoe' } })),
      start: vi.fn(),
    };
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () =>
      root?.render(
        <CssVarsProvider>
          <StudioProductions
            api={api as unknown as FullApi}
            onDirected={onDirected}
            directingProductionIds={new Set([ID])}
          />
        </CssVarsProvider>
      )
    );
    await act(async () => el(`studio-productions-row-${ID}`).click());
    await flush();
    expect(find('studio-production-direct-panel')).toBeNull();
    await act(async () => el('studio-production-direct-btn').click());
    await flush();
    expect(onDirected).toHaveBeenCalledWith('live', undefined);
    expect(el('studio-production-direct-panel').getAttribute('data-session')).toBe('live');
  });

  it('pauses the planning autosave while the director runs and reloads after it', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const api = fakeApi();
    await mountDirected(api);
    await act(async () => el('studio-production-direct-btn').click());
    await act(async () => el('studio-production-direct-submit-btn').click());
    await flush();
    await act(async () => el('fake-direct-run').click());
    expect(find('studio-production-locked')).not.toBeNull();
    await typeInto(el('production-brief-summary-input') as HTMLInputElement, 'Runners');
    await act(async () => {
      vi.advanceTimersByTime(FIELD_AUTOSAVE_DELAY_MS * 3);
    });
    expect(api.updateBrief).not.toHaveBeenCalled();
    const loads = api.get.mock.calls.length;
    api.get.mockImplementation(async () => ok(detail({ brief: { summary: 'From the director' } })));
    await act(async () => el('fake-direct-finish').click());
    await flush();
    expect(api.get.mock.calls.length).toBeGreaterThan(loads);
    expect(find('studio-production-locked')).toBeNull();
    expect((el('production-brief-summary-input') as HTMLTextAreaElement).value).toBe('From the director');
    await act(async () => {
      vi.advanceTimersByTime(FIELD_AUTOSAVE_DELAY_MS * 3);
    });
    expect(api.updateBrief).not.toHaveBeenCalled();
  });

  it('unlocks the planning fields when the reload after a director turn fails', async () => {
    const api = fakeApi();
    await mountDirected(api);
    await act(async () => el('studio-production-direct-btn').click());
    await act(async () => el('studio-production-direct-submit-btn').click());
    await flush();
    await act(async () => el('fake-direct-run').click());
    api.get.mockImplementation(async () => ({ ok: false, error: { kind: 'failed', message: 'offline' } }));
    await act(async () => el('fake-direct-finish').click());
    await flush();
    expect(el('production-brief-summary-input').matches(':disabled')).toBe(false);
  });

  it('stays locked while main reports a directed turn running, with no panel open, and reloads after', async () => {
    const api = fakeApi();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    const render = (running: boolean) =>
      act(async () =>
        root?.render(
          <CssVarsProvider>
            <StudioProductions api={api as unknown as FullApi} directingProductionIds={new Set(running ? [ID] : [])} />
          </CssVarsProvider>
        )
      );
    await render(true);
    await act(async () => el(`studio-productions-row-${ID}`).click());
    await flush();
    expect(find('studio-production-direct-panel')).toBeNull();
    expect(el('production-brief-summary-input').matches(':disabled')).toBe(true);
    const loads = api.get.mock.calls.length;
    await render(false);
    await flush();
    expect(api.get.mock.calls.length).toBeGreaterThan(loads);
    expect(el('production-brief-summary-input').matches(':disabled')).toBe(false);
  });

  async function mountWatching(api: ReturnType<typeof fakeApi>) {
    let listener: ((event: { id: string }) => void) | null = null;
    const watched = {
      ...api,
      onChanged: vi.fn((next: (event: { id: string }) => void) => {
        listener = next;
        return () => {
          listener = null;
        };
      }),
    };
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () =>
      root?.render(
        <CssVarsProvider>
          <StudioProductions api={watched as unknown as FullApi} directingProductionIds={new Set([ID])} />
        </CssVarsProvider>
      )
    );
    await act(async () => el(`studio-productions-row-${ID}`).click());
    await flush();
    return async (id = ID) => {
      await act(async () => listener?.({ id }));
      await flush();
      await flush();
    };
  }

  it('refreshes the shots board and timeline after a director tool call, without leaving the page', async () => {
    const NEW_TAKE = 'a'.repeat(24);
    const api = fakeApi();
    const toolEnded = await mountWatching(api);
    expect(find('production-shot-s2')).toBeNull();
    const workspace = el('production-workspace');
    const added = addCaptionClip(defaultStudioTimeline('ad_campaign'), 'From the director');
    api.editor.mockImplementation(async () =>
      ok(
        editorState({
          shots: [
            ...editorState().shots,
            { id: 's2', title: 'Close up', prompt: 'A label', fileIds: [NEW_TAKE], chosenFileId: NEW_TAKE },
          ],
          timeline: added.timeline,
          updatedAt: '2026-11-20T10:05:00.000Z',
        })
      )
    );
    await toolEnded('d'.repeat(24));
    expect(find('production-shot-s2')).toBeNull();
    await toolEnded();
    expect(el('production-workspace')).toBe(workspace);
    expect(el('production-shot-s2-take').querySelector('img')?.getAttribute('src')).toBe(
      `b4m-media://productions-cache/${NEW_TAKE}.png`
    );
    expect(find(`production-clip-${added.clipId}`)).not.toBeNull();
    expect(api.saveShots).not.toHaveBeenCalled();
    expect(api.saveTimeline).not.toHaveBeenCalled();
  });

  it('loads the preview of a file that was still being saved at the previous tool call', async () => {
    const NEW_TAKE = 'b'.repeat(24);
    const api = fakeApi();
    const toolEnded = await mountWatching(api);
    let ready = false;
    api.asset.mockImplementation(async ({ fileId }: { fileId: string }) =>
      fileId === NEW_TAKE && !ready
        ? { ok: false, error: { kind: 'not-ready', message: 'The file is still being saved.' } }
        : ok({
            id: fileId,
            fileName: `${fileId.slice(0, 4)}.png`,
            mimeType: 'image/png',
            mediaKind: 'image' as const,
            url: `b4m-media://productions-cache/${fileId}.png`,
          })
    );
    api.editor.mockImplementation(async () =>
      ok(
        editorState({
          shots: [
            { id: 's1', title: 'Hero shot', prompt: 'A can on ice', fileIds: [NEW_TAKE], chosenFileId: NEW_TAKE },
          ],
          updatedAt: '2026-11-20T10:05:00.000Z',
        })
      )
    );
    await toolEnded();
    expect(find('production-shot-s1-take-placeholder')).not.toBeNull();
    ready = true;
    await toolEnded();
    expect(el('production-shot-s1-take').querySelector('img')?.getAttribute('src')).toBe(
      `b4m-media://productions-cache/${NEW_TAKE}.png`
    );
  });

  it('locks the brief and brand kit inputs while the director runs, so nothing typed is lost', async () => {
    const api = fakeApi();
    await mountDirected(api);
    await act(async () => el('studio-production-direct-btn').click());
    await act(async () => el('studio-production-direct-submit-btn').click());
    await flush();
    const idea = () => el('production-brief-summary-input');
    const logoButton = () => el('production-brand-kit-logo-btn');
    expect(idea().matches(':disabled')).toBe(false);
    expect(logoButton().matches(':disabled')).toBe(false);
    await act(async () => el('fake-direct-run').click());
    expect(idea().matches(':disabled')).toBe(true);
    expect(logoButton().matches(':disabled')).toBe(true);
    await act(async () => el('fake-direct-finish').click());
    await flush();
    expect(idea().matches(':disabled')).toBe(false);
  });
});

describe('nextPollDelay', () => {
  it('backs off from the initial delay to the cap', () => {
    expect(nextPollDelay(0)).toBe(RENDER_POLL.initialMs);
    expect(nextPollDelay(1)).toBe(3_000);
    expect(nextPollDelay(50)).toBe(RENDER_POLL.maxMs);
  });
});

describe('StudioProductions', () => {
  it('says Productions is not enabled when the rollout gate refuses', async () => {
    const api = fakeApi({
      list: vi.fn(async () => ({ ok: false, error: { kind: 'not-enabled', message: 'x' } })),
    });
    await mount(api);
    expect(el('studio-productions-not-enabled').textContent).toContain('not enabled for your account');
  });

  it('shows the empty state for an account with no productions', async () => {
    await mount(fakeApi({ list: vi.fn(async () => ok({ items: [], nextSkip: null })) }));
    expect(find('studio-productions-empty')).not.toBeNull();
  });

  it('creates a production from the list and opens it', async () => {
    const api = fakeApi();
    await mount(api);
    await act(async () => el('studio-productions-new-btn').click());
    const input = el('studio-productions-create-title-input').querySelector('input');
    if (!input) throw new Error('no input');
    await typeInto(input, '  Summer ad ');
    await act(async () => el('studio-productions-create-submit-btn').click());
    await flush();
    expect(api.create).toHaveBeenCalledWith({ title: 'Summer ad', template: 'ad_campaign' });
    expect(find('studio-production-editor')).not.toBeNull();
    await act(async () => el('studio-production-back-btn').click());
    expect(find(`studio-productions-row-${'d'.repeat(24)}`)).not.toBeNull();
  });

  it('shows a refused create with the server message', async () => {
    const api = fakeApi({
      create: vi.fn(async () => ({ ok: false, error: { kind: 'failed', message: 'Creating failed: nope' } })),
    });
    await mount(api);
    await act(async () => el('studio-productions-new-btn').click());
    const input = el('studio-productions-create-title-input').querySelector('input');
    if (!input) throw new Error('no input');
    await typeInto(input, 'X');
    await act(async () => el('studio-productions-create-submit-btn').click());
    expect(el('studio-productions-create-error').textContent).toContain('nope');
  });

  it('deletes a production only after confirming', async () => {
    const api = fakeApi();
    await mount(api);
    await act(async () => el(`studio-productions-delete-btn-${ID}`).click());
    expect(el('studio-productions-delete-dialog').textContent).toContain('"Launch" will be deleted');
    await act(async () => el('studio-productions-delete-cancel-btn').click());
    expect(api.remove).not.toHaveBeenCalled();
    expect(find(`studio-productions-row-${ID}`)).not.toBeNull();
    await act(async () => el(`studio-productions-delete-btn-${ID}`).click());
    await act(async () => el('studio-productions-delete-confirm-btn').click());
    await flush();
    expect(api.remove).toHaveBeenCalledWith({ id: ID });
    expect(find(`studio-productions-row-${ID}`)).toBeNull();
    expect(find('studio-productions-delete-dialog')).toBeNull();
  });

  it('keeps the row and shows the error when a delete fails', async () => {
    const api = fakeApi({
      remove: vi.fn(async () => ({ ok: false, error: { kind: 'failed', message: 'Deleting failed: busy' } })),
    });
    await mount(api);
    await act(async () => el(`studio-productions-delete-btn-${ID}`).click());
    await act(async () => el('studio-productions-delete-confirm-btn').click());
    expect(el('studio-productions-delete-error').textContent).toContain('busy');
    expect(find(`studio-productions-row-${ID}`)).not.toBeNull();
  });

  it('shows a poster frame, or a placeholder when there is none', async () => {
    const api = fakeApi({
      poster: vi.fn(async () => ok({ url: 'b4m-media://productions-cache/p.png', mimeType: 'image/png' })),
    });
    await mount(api);
    await flush();
    expect(api.poster).toHaveBeenCalledWith({ id: ID });
    expect(el(`studio-productions-poster-img-${ID}`).getAttribute('src')).toBe('b4m-media://productions-cache/p.png');
    act(() => root?.unmount());
    root = null;
    await mount(fakeApi());
    await flush();
    expect(find(`studio-productions-poster-placeholder-${ID}`)).not.toBeNull();
    expect(find(`studio-productions-poster-img-${ID}`)).toBeNull();
  });

  it('opens a production and renames it on Enter', async () => {
    const api = fakeApi();
    await openProduction(api);
    expect(find('studio-production-editor')).not.toBeNull();
    const input = el('studio-production-title-input').querySelector('input');
    if (!input) throw new Error('no input');
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set;
      setter?.call(input, 'Spring launch');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      input.focus();
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      input.blur();
    });
    expect(api.rename).toHaveBeenCalledWith({ id: ID, title: 'Spring launch' });
    await act(async () => el('studio-production-back-btn').click());
    expect(el(`studio-productions-row-${ID}`).textContent).toContain('Spring launch');
  });

  it('shows each shot with its chosen take only, and saves a take change after a pause', async () => {
    vi.useFakeTimers();
    const api = fakeApi();
    await openProduction(api);
    expect(api.editor).toHaveBeenCalledWith({ id: ID });
    expect(el('production-shot-s1-take-label').textContent).toBe('Take 1 of 2');
    expect(el('production-shot-s1-take').querySelector('img')?.getAttribute('src')).toBe(
      `b4m-media://productions-cache/${FILE}.png`
    );
    expect(document.querySelectorAll('[data-testid="production-shot-s1-take"]')).toHaveLength(1);
    await act(async () => el('production-shot-s1-next-take-btn').click());
    expect(el('production-shot-s1-take-label').textContent).toBe('Take 2 of 2');
    expect(api.saveShots).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    expect(api.saveShots).toHaveBeenCalledWith({
      id: ID,
      shots: [expect.objectContaining({ id: 's1', chosenFileId: TAKE2 })],
    });
  });

  it('counts a clip with no chosen take as the take on show', async () => {
    const shots = [{ id: 's1', title: 'Hero shot', fileIds: [FILE, TAKE2], clipFileId: TAKE2 }];
    await openProduction(fakeApi({ editor: vi.fn(async () => ok(editorState({ shots }))) }));
    expect(el('production-shot-s1-take-label').textContent).toBe('Take 2 of 2');
    await act(async () => el('production-shot-s1-prev-take-btn').click());
    expect(el('production-shot-s1-take-label').textContent).toBe('Take 1 of 2');
  });

  it('asks the AI for one more take and re-reads the production', async () => {
    const api = fakeApi();
    await openProduction(api);
    await act(async () => el('production-shot-s1-add-take-btn').click());
    await flush();
    expect(api.action).toHaveBeenCalledWith({
      id: ID,
      action: { kind: 'regenerate_shot', shotId: 's1' },
      runId: expect.stringMatching(/^[A-Za-z0-9-]{8,64}$/),
    });
    expect(api.editor).toHaveBeenCalledTimes(2);
    expect(el('production-action-outcome').textContent).toContain('New take added');
  });

  it('adds a caption to the timeline and autosaves it', async () => {
    vi.useFakeTimers();
    const api = fakeApi();
    await openProduction(api);
    await act(async () => el('production-add-captions-btn').click());
    expect(find('production-inspector')).not.toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    expect(api.saveTimeline).toHaveBeenCalledTimes(1);
    const [[saved]] = api.saveTimeline.mock.calls as unknown as [[{ timeline: ProductionEditorState['timeline'] }]];
    expect(saved.timeline.tracks.some(track => track.kind === 'captions' && track.clips.length === 1)).toBe(true);
  });

  it('asks before leaving with timeline edits that cannot be saved, and sends nothing', async () => {
    const api = fakeApi();
    await openProduction(api);
    await act(async () => el('production-add-captions-btn').click());
    await typeInto(el('production-inspector-start-input') as HTMLInputElement, '-1');
    expect(find('production-issues')).not.toBeNull();
    await act(async () => el('studio-production-back-btn').click());
    expect(find('production-leave-dialog')).not.toBeNull();
    await act(async () => el('production-leave-cancel-btn').click());
    expect(find('production-leave-dialog')).toBeNull();
    expect(find('studio-production-editor')).not.toBeNull();
    await act(async () => el('studio-production-back-btn').click());
    await act(async () => el('production-leave-discard-btn').click());
    await flush();
    expect(find('studio-productions-list')).not.toBeNull();
    expect(api.saveTimeline).not.toHaveBeenCalled();
  });

  it('shows a save that failed on the way out on the list', async () => {
    const api = fakeApi({
      saveTimeline: vi.fn(async () => ({ ok: false, error: { kind: 'failed', message: 'offline' } })),
    });
    await openProduction(api);
    await act(async () => el('production-add-captions-btn').click());
    await act(async () => el('studio-production-back-btn').click());
    await flush();
    expect(api.saveTimeline).toHaveBeenCalledTimes(1);
    expect(el('studio-productions-exit-error').textContent).toContain('Your last edit was not saved: offline');
    await act(async () => el('studio-productions-exit-error-dismiss-btn').click());
    expect(find('studio-productions-exit-error')).toBeNull();
  });

  it('exports the selected sizes and shows the new job', async () => {
    const started = job({ id: 'j2', groupId: 'g2', state: 'pending', progress: null });
    const renders = vi.fn(async () => ok<ProductionRenderJob[]>([]));
    const api = fakeApi({
      renders,
      render: vi.fn(async () => {
        // The server lists a job as soon as it accepts the export.
        renders.mockResolvedValue(ok([started]));
        return ok([started]);
      }),
    });
    await openProduction(api);
    expect(el('studio-production-output-o2').getAttribute('aria-pressed')).toBe('true');
    await act(async () => el('studio-production-output-o2').click());
    expect(el('studio-production-output-o2').getAttribute('aria-pressed')).toBe('false');
    expect(el('studio-production-export-btn').textContent).toBe('Export');
    expect(el('studio-production-export-btn').getAttribute('aria-label')).toBe('Export 1 size');
    await act(async () => el('studio-production-export-btn').click());
    await flush();
    expect(api.render).toHaveBeenCalledWith({ id: ID, outputIds: ['o1'] });
    expect(find('studio-production-render-j2')).not.toBeNull();
  });

  it('shows a refused export with the server message', async () => {
    const api = fakeApi({
      render: vi.fn(async () => ({
        ok: false,
        error: { kind: 'failed', message: 'Starting the export failed: Add a clip first.' },
      })),
    });
    await openProduction(api);
    await act(async () => el('studio-production-export-btn').click());
    expect(el('studio-production-export-error').textContent).toContain('Add a clip first.');
  });

  it('polls an in-flight render with backoff and stops once it is terminal', async () => {
    vi.useFakeTimers();
    const renders = vi
      .fn()
      .mockResolvedValueOnce(ok([job()]))
      .mockResolvedValueOnce(ok([job({ progress: 0.9 })]))
      .mockResolvedValue(ok([job({ state: 'succeeded', progress: 1, fileId: FILE })]));
    const api = fakeApi({ renders });
    await openProduction(api);
    expect(renders).toHaveBeenCalledTimes(1);
    expect(find('studio-production-render-progress-j1')).not.toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(nextPollDelay(0)));
    expect(renders).toHaveBeenCalledTimes(2);
    await act(async () => vi.advanceTimersByTimeAsync(nextPollDelay(1)));
    expect(renders).toHaveBeenCalledTimes(3);
    expect(find('studio-production-render-progress-j1')).toBeNull();
    expect(find('studio-production-render-state-succeeded')).toBeNull();
    expect(find('studio-production-render-play-j1')).not.toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(RENDER_POLL.maxMs * 4));
    expect(renders).toHaveBeenCalledTimes(3);
  });

  it('gives up after the poll cap and offers to check again', async () => {
    vi.useFakeTimers();
    const renders = vi.fn(async () => ok([job()]));
    const api = fakeApi({ renders });
    await openProduction(api);
    for (let attempt = 0; attempt < RENDER_POLL.maxPolls + 5; attempt++) {
      await act(async () => vi.advanceTimersByTimeAsync(RENDER_POLL.maxMs));
    }
    expect(renders).toHaveBeenCalledTimes(RENDER_POLL.maxPolls);
    expect(find('studio-production-renders-stalled')).not.toBeNull();
    await act(async () => el('studio-production-renders-refresh-btn').click());
    expect(renders).toHaveBeenCalledTimes(RENDER_POLL.maxPolls + 1);
  });

  it('shows the latest export batch and folds older ones behind a disclosure', async () => {
    const api = fakeApi({
      renders: vi.fn(async () =>
        ok([
          job({ id: 'j3', groupId: 'g3', state: 'succeeded', progress: 1, fileId: FILE }),
          job({ id: 'j2', groupId: 'g2', state: 'failed', progress: null, errorMessage: 'Out of credits' }),
          job({ id: 'j1', groupId: 'g1', state: 'succeeded', progress: 1, fileId: FILE }),
        ])
      ),
    });
    await openProduction(api);
    expect(find('studio-production-render-j3')).not.toBeNull();
    expect(find('studio-production-render-j2')).toBeNull();
    expect(el('studio-production-renders-earlier-btn').textContent).toContain('Earlier exports (2)');
    await act(async () => el('studio-production-renders-earlier-btn').click());
    expect(find('studio-production-render-j1')).not.toBeNull();
    expect(el('studio-production-render-state-failed').textContent).toBe('Failed');
  });

  it('stops polling when the editor closes', async () => {
    vi.useFakeTimers();
    const renders = vi.fn(async () => ok([job()]));
    const api = fakeApi({ renders });
    await openProduction(api);
    await act(async () => el('studio-production-back-btn').click());
    await act(async () => vi.advanceTimersByTimeAsync(RENDER_POLL.maxMs * 10));
    expect(renders).toHaveBeenCalledTimes(1);
  });

  it('creates a short film with its brief and chosen sizing', async () => {
    const api = fakeApi();
    await mount(api);
    await act(async () => el('studio-productions-new-btn').click());
    await act(async () => el('studio-productions-create-template-select').querySelector('button')?.click());
    const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
      node => node.textContent === 'Short film'
    );
    if (!option) throw new Error('no short film option');
    await act(async () => option.click());
    const title = el('studio-productions-create-title-input').querySelector('input');
    const premise = el('studio-productions-short-film-premise-input') as HTMLInputElement;
    if (!title) throw new Error('no input');
    await typeInto(title, 'Lighthouse');
    await typeInto(premise, ' A keeper ');
    await act(async () => el('studio-productions-short-film-length-90s').click());
    await act(async () => el('studio-productions-short-film-aspect-9x16-checkbox').querySelector('input')?.click());
    await act(async () => el('studio-productions-create-submit-btn').click());
    await flush();
    expect(api.create).toHaveBeenCalledWith({
      title: 'Lighthouse',
      template: 'short_film',
      brief: { summary: 'A keeper' },
      sizing: { durationMs: 90_000, aspects: ['16:9', '9:16'] },
    });
  });

  it('sends an optional brief with a non-film production', async () => {
    const api = fakeApi();
    await mount(api);
    await act(async () => el('studio-productions-new-btn').click());
    const title = el('studio-productions-create-title-input').querySelector('input');
    if (!title) throw new Error('no input');
    await typeInto(title, 'Ad');
    await act(async () => {
      const area = el('studio-productions-create-brief-input') as HTMLTextAreaElement;
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(area, 'Cold brew');
      area.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => el('studio-productions-create-submit-btn').click());
    await flush();
    expect(api.create).toHaveBeenCalledWith({ title: 'Ad', template: 'ad_campaign', brief: { summary: 'Cold brew' } });
  });

  it('autosaves the brief after the debounce and shows the save status', async () => {
    vi.useFakeTimers();
    const api = fakeApi();
    await openProduction(api);
    await typeInto(el('production-brief-summary-input') as HTMLInputElement, 'Commuters');
    expect(el('studio-production-save-status').textContent).toBe('Unsaved changes');
    expect(api.updateBrief).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTimeAsync(FIELD_AUTOSAVE_DELAY_MS));
    expect(api.updateBrief).toHaveBeenCalledWith({ id: ID, brief: { summary: 'Commuters' } });
    expect(el('studio-production-save-status').textContent).toBe('Saved');
  });

  it('shows a refused brief save as not saved', async () => {
    vi.useFakeTimers();
    const api = fakeApi({
      updateBrief: vi.fn(async () => ({
        ok: false,
        error: { kind: 'failed', message: 'Saving the brief failed: no' },
      })),
    });
    await openProduction(api);
    await typeInto(el('production-brief-summary-input') as HTMLInputElement, 'X');
    await act(async () => vi.advanceTimersByTimeAsync(FIELD_AUTOSAVE_DELAY_MS));
    expect(el('studio-production-save-status').textContent).toBe('Not saved: Saving the brief failed: no');
  });

  it('picks a brand kit logo from the Library and saves the kit', async () => {
    vi.useFakeTimers();
    const api = fakeApi();
    await openProduction(api);
    await act(async () => el('production-brand-kit-logo-btn').click());
    await act(async () => vi.advanceTimersByTimeAsync(400));
    expect(api.libraryImages).toHaveBeenCalledWith({});
    await act(async () => el(`production-library-picker-item-${FILE}`).click());
    await act(async () => el('production-library-picker-add-btn').click());
    expect(find('production-library-picker')).toBeNull();
    expect(find('production-brand-kit-logo')).not.toBeNull();
    await act(async () => el('production-brand-kit-add-color-btn').click());
    await act(async () => vi.advanceTimersByTimeAsync(FIELD_AUTOSAVE_DELAY_MS));
    expect(api.updateBrandKit).toHaveBeenCalledWith({
      id: ID,
      brandKit: { colors: ['#3366FF'], productFileIds: [], characters: [], logoFileId: FILE },
    });
  });

  it('plays a finished export from its local copy', async () => {
    const api = fakeApi({ renders: vi.fn(async () => ok([job({ state: 'succeeded', progress: 1, fileId: FILE })])) });
    await openProduction(api);
    expect(el('studio-production-render-play-j1').getAttribute('aria-label')).toBe('Play preview');
    await act(async () => el('studio-production-render-play-j1').click());
    await flush();
    expect(el('studio-production-render-play-j1').getAttribute('aria-label')).toBe('Hide preview');
    expect(api.media).toHaveBeenCalledWith({ fileId: FILE });
    expect(el('studio-production-render-video').getAttribute('src')).toBe('b4m-media://productions-cache/x.mp4');
  });
});

describe('looks', () => {
  const NEW_ID = 'd'.repeat(24);

  afterEach(() => noSample.clear());

  function lookApi() {
    let look: string | undefined;
    const directApi = {
      state: vi.fn(async () =>
        ok({
          session: null,
          brief: '',
          template: 'ad_campaign' as const,
          durationMs: 15_000,
          steps: {},
          pricing: { imageCredits: 10, videoModelIds: null, musicModelIds: null },
          ...(look ? { look } : {}),
        })
      ),
      start: vi.fn(),
      save: vi.fn(async (request: { id: string; look?: string | null }) => {
        look = request.look ?? undefined;
        return ok(null);
      }),
    };
    (window as unknown as { b4m: Record<string, unknown> }).b4m.productionDirect = directApi;
    return directApi;
  }

  async function mountLooks() {
    const api = fakeApi({ get: vi.fn(async ({ id }: { id: string }) => ok(detail({ id }))) });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () =>
      root?.render(
        <CssVarsProvider>
          <StudioProductions api={api as unknown as FullApi} onDirected={vi.fn()} />
        </CssVarsProvider>
      )
    );
    await flush();
    return api;
  }

  const titleInput = () => el('studio-productions-create-title-input').querySelector('input')!;
  const press = async (testId: string) => {
    await act(async () => el(testId).click());
    await flush();
  };
  const pressed = (testId: string) => el(testId).getAttribute('aria-pressed');

  it('opens the New production form from the gallery with the look chosen and the typed text kept', async () => {
    lookApi();
    await mountLooks();
    await press('studio-productions-new-btn');
    expect(pressed('studio-productions-create-look-none')).toBe('true');
    await typeInto(titleInput(), 'Summer ad');
    await press('template-card-cinematic');
    expect(pressed('studio-productions-create-look-cinematic')).toBe('true');
    expect(titleInput().value).toBe('Summer ad');
    expect(document.activeElement).toBe(titleInput());
  });

  it('saves the chosen look, then shows it in the Brief tab and the Direct dialog', async () => {
    const directApi = lookApi();
    const api = await mountLooks();
    await press('template-card-cinematic');
    await typeInto(titleInput(), 'Summer ad');
    await press('studio-productions-create-submit-btn');
    expect(api.create).toHaveBeenCalledWith({ title: 'Summer ad', template: 'ad_campaign' });
    expect(directApi.save).toHaveBeenCalledWith({ id: NEW_ID, look: 'cinematic' });
    expect(pressed('production-brief-look-cinematic')).toBe('true');
    await press('studio-production-direct-btn');
    expect(pressed('studio-production-direct-look-cinematic')).toBe('true');
    expect(directApi.start).not.toHaveBeenCalled();
  });

  it('saves no look when none is chosen', async () => {
    const directApi = lookApi();
    await mountLooks();
    await press('studio-productions-new-btn');
    await typeInto(titleInput(), 'Plain ad');
    await press('studio-productions-create-submit-btn');
    expect(find('studio-production-editor')).not.toBeNull();
    expect(directApi.save).not.toHaveBeenCalled();
  });

  it('still opens the production and says why when the look cannot be saved', async () => {
    const directApi = lookApi();
    directApi.save.mockRejectedValueOnce(new Error('Disk full'));
    await mountLooks();
    await press('template-card-cinematic');
    await typeInto(titleInput(), 'Summer ad');
    await press('studio-productions-create-submit-btn');
    expect(find('studio-production-editor')).not.toBeNull();
    expect(el('studio-productions-exit-error').textContent).toContain('The template was not saved: ');
    expect(el('studio-productions-exit-error').textContent).toContain('Disk full');
  });

  it('offers no look that has no sample video', async () => {
    noSample.add('cinematic');
    lookApi();
    await mountLooks();
    expect(find('template-card-app-launch')).not.toBeNull();
    expect(find('template-card-cinematic')).toBeNull();
    await press('studio-productions-new-btn');
    expect(find('studio-productions-create-look-cinematic')).toBeNull();
  });

  it('plays a gallery sample only while hovered or focused', async () => {
    lookApi();
    await mountLooks();
    const card = el('template-card-app-launch');
    expect(card.querySelector('video')).toBeNull();
    await act(async () => card.focus());
    expect(card.querySelector('video')?.loop).toBe(true);
    await act(async () => card.blur());
    expect(card.querySelector('video')).toBeNull();
  });

  it('keeps the gallery poster still when reduced motion is set', async () => {
    const original = window.matchMedia;
    window.matchMedia = ((query: string) => ({ ...original(query), matches: true })) as typeof window.matchMedia;
    try {
      lookApi();
      await mountLooks();
      const card = el('template-card-app-launch');
      await act(async () => card.focus());
      expect(card.querySelector('video')).toBeNull();
      expect(card.querySelector('img')?.getAttribute('src')).toBe('app-launch.jpg');
    } finally {
      window.matchMedia = original;
    }
  });

  it('offers no looks without the Direct bridge', async () => {
    await mountLooks();
    expect(find('template-gallery')).toBeNull();
    await press('studio-productions-new-btn');
    expect(find('studio-productions-create-looks')).toBeNull();
  });
});
