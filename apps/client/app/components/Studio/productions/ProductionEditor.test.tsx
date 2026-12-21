import { forwardRef, useImperativeHandle, useState, type ReactNode } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultStudioTimeline, type IFabFileDocument, type StudioCompositionResponse } from '@bike4mind/common';
import { getThemeConfig } from '@client/app/utils/themes';

const VIDEO_FILE_ID = 'f'.repeat(24);

type BlockArgs = { current: { pathname: string }; next: { pathname: string } };
const leaving: BlockArgs = {
  current: { pathname: '/studio/productions/c1' },
  next: { pathname: '/studio/productions' },
};
const stayingOnPage: BlockArgs = {
  current: { pathname: '/studio/productions/c1' },
  next: { pathname: '/studio/productions/c1' },
};

const h = vi.hoisted(() => ({
  updateMutate: vi.fn(),
  upload: vi.fn(),
  pickedFiles: [] as unknown[],
  blocker: {
    options: null as null | { shouldBlockFn: (args: BlockArgs) => boolean; enableBeforeUnload: boolean },
    status: 'idle' as 'idle' | 'blocked',
    proceed: vi.fn(),
    reset: vi.fn(),
  },
}));

vi.mock('@tanstack/react-router', async importOriginal => ({
  ...(await importOriginal<typeof import('@tanstack/react-router')>()),
  Link: forwardRef<HTMLAnchorElement, { to: string; children?: ReactNode }>(function LinkStub(
    { to, children, ...rest },
    ref
  ) {
    return (
      <a ref={ref} href={to} {...rest}>
        {children}
      </a>
    );
  }),
  useBlocker: (options: { shouldBlockFn: (args: BlockArgs) => boolean; enableBeforeUnload: boolean }) => {
    h.blocker.options = options;
    return { status: h.blocker.status, proceed: h.blocker.proceed, reset: h.blocker.reset };
  },
}));

vi.mock('@client/app/hooks/data/studioCompositions', () => ({
  compositionErrorMessage: () => 'failed',
  compositionErrorIssues: () => [],
  studioCompositionKeys: { detail: (id: string) => ['studioCompositions', 'detail', id] },
  useStudioCompositions: () => ({ data: [] }),
  useCreateStudioComposition: () => ({ mutate: vi.fn(), isPending: false }),
  useUpdateStudioComposition: () => ({
    mutate: h.updateMutate,
    mutateAsync: h.updateMutate,
    isPending: false,
    isError: false,
    error: null,
  }),
}));
vi.mock('@client/app/utils/filesAPICalls', () => ({
  createFabFileOnServerWithUpload: (...args: unknown[]) => h.upload(...args),
  getFabFileByIdFromServer: async (id: string) => ({
    id,
    fileName: 'hero.mp4',
    mimeType: 'video/mp4',
    fileUrl: 'https://files.test/hero.mp4',
  }),
}));
vi.mock('./probeMediaDuration', () => ({ probeMediaDurationMs: async () => 6_000 }));
// The Library browser has its own tests; here it only has to open and hand back the picked files.
vi.mock('@client/app/hooks/useFeatureEnabled', () => ({
  useFeatureEnabled: () => ({ isFeatureEnabled: () => false, isAdminFeatureEnabled: () => true, isLoading: false }),
}));
vi.mock('@client/app/components/Files/EmbeddedFileBrowser', () => ({
  default: forwardRef(function PickerStub(
    {
      onAdd,
      lockedFilters,
      initialFilters,
    }: { onAdd: (files: unknown[]) => void; lockedFilters?: { type: string }; initialFilters?: { type: string } },
    ref
  ) {
    const [open, setOpen] = useState(false);
    useImperativeHandle(ref, () => ({ handleOpen: () => setOpen(true) }));
    if (!open) return null;
    return (
      <button
        type="button"
        data-testid="picker-stub-add"
        data-filter={lockedFilters?.type ?? initialFilters?.type}
        onClick={() => {
          setOpen(false);
          onAdd(h.pickedFiles);
        }}
      >
        Add
      </button>
    );
  }),
}));

import ProductionEditor from './ProductionEditor';
import { ProductionActionsContext, type ProductionActions } from './productionActionsContext';
import { FIELD_AUTOSAVE_DELAY_MS } from './useFieldAutosave';
import { forgetStages } from './productionStages';
import { SAVE_DEBOUNCE_MS } from './useTimelineAutosave';

const appTheme = extendTheme({ ...getThemeConfig() });

const renderEditor = (
  composition: StudioCompositionResponse,
  locked = false,
  actions: Partial<ProductionActions> | null = null,
  exportSignal = 0
) => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const value: ProductionActions | null = actions && {
    running: null,
    run: vi.fn(async () => undefined),
    creditsFor: () => 12,
    ...actions,
  };
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>
      <CssVarsProvider theme={appTheme}>
        <ProductionActionsContext.Provider value={value}>{children}</ProductionActionsContext.Provider>
      </CssVarsProvider>
    </QueryClientProvider>
  );
  const result = render(<ProductionEditor composition={composition} locked={locked} exportSignal={exportSignal} />, {
    wrapper: Wrapper,
  });
  return {
    ...result,
    rerenderWithSignal: (signal: number) =>
      result.rerender(<ProductionEditor composition={composition} locked={locked} exportSignal={signal} />),
  };
};

const composition = (): StudioCompositionResponse => ({
  id: 'c'.repeat(24),
  title: 'Spring ad',
  template: 'ad_campaign',
  brief: {},
  brandKit: { colors: [], productFileIds: [], characters: [] },
  shots: [],
  timeline: defaultStudioTimeline('ad_campaign'),
  createdAt: new Date(),
  updatedAt: new Date(),
});

// Stages stay mounted but hidden, so role queries must include hidden elements.
const clipsIn = (lane: string) =>
  within(screen.getByTestId(`production-lane-${lane}`)).queryAllByRole('button', { hidden: true });

beforeEach(() => {
  vi.clearAllMocks();
  h.pickedFiles = [];
  h.blocker.status = 'idle';
  h.blocker.options = null;
  forgetStages();
});

afterEach(() => {
  vi.useRealTimers();
});

const elapse = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

describe('ProductionEditor', () => {
  it('draws only the captions lane for an empty timeline and previews the first output', () => {
    renderEditor(composition());
    expect(screen.getByTestId('production-lane-captions')).toBeInTheDocument();
    for (const kind of ['video', 'voice', 'sfx', 'music']) {
      expect(screen.queryByTestId(`production-lane-${kind}`)).toBeNull();
    }
    expect(screen.getByTestId('production-add-video-btn')).toBeInTheDocument();
    expect(screen.getByTestId('production-preview-stage')).toHaveAttribute('data-aspect-ratio', '16:9');
    expect(screen.getByTestId('production-save-status')).toHaveAttribute('data-status', 'saved');
  });

  it('cycles the preview through the header sizes from its corner tag', () => {
    renderEditor(composition());
    const tag = screen.getByTestId('production-preview-size-tag');
    for (const ratio of ['9:16', '1:1', '16:9']) {
      fireEvent.click(tag);
      expect(screen.getByTestId('production-preview-stage')).toHaveAttribute('data-aspect-ratio', ratio);
    }
  });

  it('opens a new production on Brief, one with shots on Shots and one with clips on Edit', () => {
    const { unmount } = renderEditor(composition());
    expect(screen.getByTestId('production-stage-tab-brief')).toHaveAttribute('aria-selected', 'true');
    unmount();
    forgetStages();
    const second = renderEditor({ ...composition(), shots: [{ id: 's1', title: 'Hook', fileIds: [] }] });
    expect(screen.getByTestId('production-stage-tab-shots')).toHaveAttribute('aria-selected', 'true');
    second.unmount();
    forgetStages();
    const timeline = defaultStudioTimeline('ad_campaign');
    renderEditor({
      ...composition(),
      timeline: {
        ...timeline,
        tracks: timeline.tracks.map(track =>
          track.kind === 'video'
            ? { ...track, clips: [{ id: 'v1', fileId: VIDEO_FILE_ID, startMs: 0, durationMs: 1000 }] }
            : track
        ),
      } as StudioCompositionResponse['timeline'],
    });
    expect(screen.getByTestId('production-stage-tab-edit')).toHaveAttribute('aria-selected', 'true');
  });

  it('remembers the stage picked for a production when it opens again', () => {
    const { unmount } = renderEditor(composition());
    fireEvent.click(screen.getByTestId('production-stage-tab-export'));
    expect(screen.getByTestId('production-stage-tab-export')).toHaveAttribute('aria-selected', 'true');
    unmount();
    renderEditor(composition());
    expect(screen.getByTestId('production-stage-tab-export')).toHaveAttribute('aria-selected', 'true');
  });

  it('jumps to Export when the export signal changes, and reopens there', () => {
    const { rerenderWithSignal, unmount } = renderEditor(composition(), false, null, 0);
    expect(screen.getByTestId('production-stage-tab-brief')).toHaveAttribute('aria-selected', 'true');
    rerenderWithSignal(1);
    expect(screen.getByTestId('production-stage-tab-export')).toHaveAttribute('aria-selected', 'true');
    unmount();
    renderEditor(composition(), false, null, 1);
    expect(screen.getByTestId('production-stage-tab-export')).toHaveAttribute('aria-selected', 'true');
  });

  it('saves the title on Enter and restores it on Escape', () => {
    renderEditor(composition());
    const title = screen.getByTestId('production-title-input');
    title.focus();
    fireEvent.change(title, { target: { value: 'Summer ad' } });
    fireEvent.keyDown(title, { key: 'Enter' });
    expect(h.updateMutate).toHaveBeenLastCalledWith({ title: 'Summer ad' }, expect.anything());

    title.focus();
    fireEvent.change(title, { target: { value: 'Typo' } });
    fireEvent.keyDown(title, { key: 'Escape' });
    expect(title).toHaveValue('Spring ad');
  });

  it('merges the brief save state into the one header status', () => {
    renderEditor(composition());
    fireEvent.change(screen.getByTestId('production-brief-summary-input'), { target: { value: 'Cold brew' } });
    expect(screen.getByTestId('production-save-status')).toHaveAttribute('data-status', 'pending');
    expect(screen.queryByTestId('production-brief-save-status')).toBeNull();
  });

  it('shows a failed brief save in the header status', async () => {
    vi.useFakeTimers();
    h.updateMutate.mockRejectedValueOnce(new Error('boom'));
    renderEditor(composition());
    fireEvent.change(screen.getByTestId('production-brief-summary-input'), { target: { value: 'Cold brew' } });
    await elapse(FIELD_AUTOSAVE_DELAY_MS);
    const status = screen.getByTestId('production-save-status');
    expect(status).toHaveAttribute('data-status', 'error');
    expect(status).toHaveTextContent('Not saved: failed');
  });

  it('holds Direct while a brief product photo uploads', async () => {
    let finish: (file: { id: string; fileName: string; mimeType: string }) => void = () => undefined;
    h.upload.mockReturnValue(new Promise(resolve => (finish = resolve)));
    renderEditor({ ...composition(), template: 'ad_campaign' });
    const input = screen.getByTestId('production-brief-product-photo-upload-input');
    fireEvent.change(input, { target: { files: [new File(['x'], 'shoe.png', { type: 'image/png' })] } });
    await waitFor(() => expect(screen.getByTestId('production-direct-btn')).toBeDisabled());
    await act(async () => finish({ id: VIDEO_FILE_ID, fileName: 'shoe.png', mimeType: 'image/png' }));
    await waitFor(() => expect(screen.getByTestId('production-direct-btn')).toBeEnabled());
  });

  it('drops only the chosen take from a shot', async () => {
    const takes = ['1', '2'].map(digit => ({
      id: digit.repeat(24),
      fileName: `take-${digit}.mp4`,
      mimeType: 'video/mp4',
      fileUrl: `https://files.test/take-${digit}.mp4`,
    }));
    renderEditor({
      ...composition(),
      shots: [{ id: 'shot-1', title: 'Hook', fileIds: takes.map(take => take.id), chosenFileId: takes[0].id }],
    });
    fireEvent.click(screen.getByTestId('production-shot-0-drop-take-btn'));
    expect(screen.queryByTestId(`production-shot-0-take-${takes[0].id}`)).toBeNull();
    expect(screen.getByTestId(`production-shot-0-take-${takes[1].id}`)).toBeInTheDocument();
  });

  it('opens the clip inspector as a popover and closes it on Escape', () => {
    renderEditor(composition());
    fireEvent.click(screen.getByTestId('production-add-captions-btn'));
    expect(screen.getByTestId('production-inspector-popover')).toBeInTheDocument();
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(screen.queryByTestId('production-inspector-popover')).toBeNull();
  });

  it('adds a caption, edits its text in the inspector and shows it in the preview', () => {
    renderEditor(composition());
    fireEvent.click(screen.getByTestId('production-add-captions-btn'));
    expect(clipsIn('captions')).toHaveLength(1);

    fireEvent.change(screen.getByTestId('production-inspector-text-input'), { target: { value: 'Buy now' } });
    expect(screen.getByTestId('production-preview')).toHaveTextContent('Buy now');
  });

  it('adds a Library video to the video track at its own length', async () => {
    h.pickedFiles = [
      { id: VIDEO_FILE_ID, fileName: 'hero.mp4', mimeType: 'video/mp4', fileUrl: 'https://files.test/hero.mp4' },
    ] as Partial<IFabFileDocument>[];
    renderEditor(composition());

    fireEvent.click(screen.getByTestId('production-add-video-btn'));
    expect(screen.getByTestId('picker-stub-add')).toHaveAttribute('data-filter', 'video');
    fireEvent.click(screen.getByTestId('picker-stub-add'));

    await waitFor(() => expect(clipsIn('video')).toHaveLength(1));
    const [clip] = clipsIn('video');
    // A clip shows a readable name, never the raw file name.
    await waitFor(() => expect(within(clip).getByText('Hero')).toBeInTheDocument());
    expect(clip).not.toHaveTextContent('hero.mp4');
    expect(screen.getByTestId('production-inspector-duration-input')).toHaveValue(6);
  });

  it('filters the picker to audio for the audio tracks', () => {
    renderEditor(composition());
    fireEvent.click(screen.getByTestId('production-add-music-btn'));
    expect(screen.getByTestId('picker-stub-add')).toHaveAttribute('data-filter', 'audio');
  });

  it('saves a valid edit after a pause', async () => {
    vi.useFakeTimers();
    renderEditor(composition());
    fireEvent.click(screen.getByTestId('production-add-captions-btn'));
    expect(screen.getByTestId('production-save-status')).toHaveAttribute('data-status', 'pending');

    await elapse(SAVE_DEBOUNCE_MS - 1);
    expect(h.updateMutate).not.toHaveBeenCalled();
    await elapse(1);
    expect(h.updateMutate).toHaveBeenCalledTimes(1);
    const [body] = h.updateMutate.mock.calls[0];
    expect(body.timeline.tracks.find((track: { kind: string }) => track.kind === 'captions')).toMatchObject({
      clips: [{ text: 'New caption' }],
    });
  });

  it('holds the save and lists the issue while two clips overlap', async () => {
    vi.useFakeTimers();
    renderEditor(composition());
    fireEvent.click(screen.getByTestId('production-add-captions-btn'));
    fireEvent.click(screen.getByTestId('production-add-captions-btn'));
    // Pull the second caption back over the first.
    fireEvent.change(screen.getByTestId('production-inspector-start-input'), { target: { value: '1' } });

    expect(screen.getByTestId('production-save-status')).toHaveAttribute('data-status', 'invalid');
    expect(screen.getByTestId('production-issues')).toBeInTheDocument();
    // The validator flags the later clip of an overlapping pair.
    expect(clipsIn('captions').filter(clip => clip.dataset.invalid === 'true')).toHaveLength(1);
    await elapse(SAVE_DEBOUNCE_MS * 2);
    expect(h.updateMutate).not.toHaveBeenCalled();
  });

  it('guards navigation only while the unsaved edits cannot be sent on the way out', () => {
    renderEditor(composition());
    expect(h.blocker.options).toMatchObject({ enableBeforeUnload: false });
    expect(h.blocker.options?.shouldBlockFn(leaving)).toBe(false);

    fireEvent.click(screen.getByTestId('production-add-captions-btn'));
    expect(h.blocker.options).toMatchObject({ enableBeforeUnload: true });
    expect(h.blocker.options?.shouldBlockFn(leaving)).toBe(false);

    fireEvent.click(screen.getByTestId('production-add-captions-btn'));
    fireEvent.change(screen.getByTestId('production-inspector-start-input'), { target: { value: '1' } });
    expect(h.blocker.options?.shouldBlockFn(leaving)).toBe(true);
    expect(h.blocker.options?.shouldBlockFn(stayingOnPage)).toBe(false);
  });

  it('enables the unload guard for a field edit that has not saved yet', () => {
    renderEditor(composition());
    expect(h.blocker.options).toMatchObject({ enableBeforeUnload: false });

    fireEvent.change(screen.getByTestId('production-brief-summary-input'), { target: { value: 'Cold brew' } });
    expect(h.blocker.options).toMatchObject({ enableBeforeUnload: true });
  });

  it('asks before discarding edits when navigation is blocked', () => {
    h.blocker.status = 'blocked';
    renderEditor(composition());
    fireEvent.click(screen.getByTestId('production-leave-discard-btn'));
    expect(h.blocker.proceed).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId('production-leave-cancel-btn'));
    expect(h.blocker.reset).toHaveBeenCalledTimes(1);
  });

  it('builds a shot from Library takes and sends the board to the video track', async () => {
    const takes = ['1', '2'].map(digit => ({
      id: digit.repeat(24),
      fileName: `take-${digit}.mp4`,
      mimeType: 'video/mp4',
      fileUrl: `https://files.test/take-${digit}.mp4`,
    }));
    h.pickedFiles = takes;
    vi.useFakeTimers();
    renderEditor({
      ...composition(),
      shots: [
        { id: 'shot-1', title: 'Hook', intent: 'hook', fileIds: [] },
        { id: 'shot-2', title: 'Product', fileIds: [] },
      ],
    });
    fireEvent.click(screen.getByTestId('production-shots-advanced-btn'));
    expect(screen.getByTestId('production-shots-send-all-btn')).toHaveAttribute('aria-disabled', 'true');
    fireEvent.keyDown(screen.getByTestId('production-shots-send-all-btn'), { key: 'Escape' });

    fireEvent.click(screen.getByTestId('production-shot-0-add-takes-btn'));
    fireEvent.click(screen.getByTestId('picker-stub-add'));
    const second = `production-shot-0-take-${takes[1].id}`;
    await elapse(0);
    fireEvent.click(screen.getByTestId(`${second}-select-btn`));
    expect(screen.getByTestId(second)).toHaveAttribute('data-selected', 'true');

    fireEvent.click(screen.getByTestId('production-shot-1-down-btn'));
    fireEvent.click(screen.getByTestId('production-shot-0-up-btn'));
    expect(screen.getByTestId('production-shot-0')).toHaveAttribute('data-shot-id', 'shot-1');

    // The take's media kind comes from its Library record, which the thumbnails load.
    await elapse(0);
    expect(screen.getByTestId(second)).toHaveAttribute('title', 'hero.mp4');
    fireEvent.click(screen.getByTestId('production-shots-advanced-btn'));
    fireEvent.click(screen.getByTestId('production-shots-send-all-btn'));
    await elapse(0);
    expect(clipsIn('video')).toHaveLength(1);

    await elapse(FIELD_AUTOSAVE_DELAY_MS);
    expect(h.updateMutate).toHaveBeenCalledWith({
      shots: [expect.objectContaining({ id: 'shot-1', chosenFileId: takes[1].id }), expect.anything()],
    });
  });

  it('saves the brief as it is typed', async () => {
    vi.useFakeTimers();
    renderEditor(composition());
    fireEvent.change(screen.getByTestId('production-brief-summary-input'), {
      target: { value: 'Cold brew, hot summer' },
    });
    await elapse(FIELD_AUTOSAVE_DELAY_MS);
    expect(h.updateMutate).toHaveBeenCalledWith({ brief: { summary: 'Cold brew, hot summer' } });
    fireEvent.change(screen.getByTestId('production-brief-summary-input'), { target: { value: '' } });
    await elapse(FIELD_AUTOSAVE_DELAY_MS);
    expect(h.updateMutate).toHaveBeenLastCalledWith({ brief: {} });
  });

  it('offers one Direct entry point in the toolbar and text hints in the empty areas of a new production', () => {
    renderEditor({
      ...composition(),
      shots: [
        { id: 'shot-1', title: 'Hook', intent: 'hook', fileIds: [] },
        { id: 'shot-2', title: 'Product', intent: 'product reveal', fileIds: [] },
      ],
    });
    const toolbarDirect = screen.getByTestId('production-direct-btn');
    expect(toolbarDirect).toHaveTextContent('Direct');
    expect(toolbarDirect).toBeEnabled();
    expect(screen.getByTestId('production-shots-unstarted')).toBeInTheDocument();
    expect(screen.getByTestId('production-shots-unstarted')).toHaveTextContent('Use Direct to build it');
    expect(screen.getByTestId('production-timeline-empty')).toHaveTextContent('Use Direct above');
    expect(screen.queryByTestId('production-shots-empty-direct-btn')).toBeNull();
    expect(screen.queryByTestId('production-timeline-empty-direct-btn')).toBeNull();
  });

  it('drops the empty-state Direct actions once shots are authored and clips placed', () => {
    renderEditor({
      ...composition(),
      shots: [{ id: 'shot-1', title: 'Hook', prompt: 'A runner at dawn', fileIds: [] }],
    });
    expect(screen.queryByTestId('production-shots-unstarted')).toBeNull();
    fireEvent.click(screen.getByTestId('production-add-captions-btn'));
    expect(screen.queryByTestId('production-timeline-empty')).toBeNull();
    expect(screen.getByTestId('production-direct-btn')).toBeInTheDocument();
  });

  it('shows that the AI is editing and saves no local draft while locked, not even on unmount', async () => {
    vi.useFakeTimers();
    const { unmount } = renderEditor(composition(), true);
    expect(screen.getByTestId('production-ai-editing')).toHaveTextContent('AI is editing...');
    expect(screen.getByTestId('production-ai-editing')).toHaveAttribute('data-reason', 'unknown');
    expect(screen.getByTestId('production-editor')).toHaveAttribute('data-locked', 'true');

    fireEvent.click(screen.getByTestId('production-add-captions-btn'));
    fireEvent.change(screen.getByTestId('production-brief-summary-input'), { target: { value: 'Mine' } });
    await elapse(SAVE_DEBOUNCE_MS + FIELD_AUTOSAVE_DELAY_MS);
    unmount();
    await elapse(100);
    expect(h.updateMutate).not.toHaveBeenCalled();
  });

  it('names Direct in the lock banner while it edits the production', () => {
    renderEditor(composition(), true, { blockedReason: 'Direct is editing this production' });
    const banner = screen.getByTestId('production-ai-editing');
    expect(banner).toHaveTextContent('Direct is editing this production...');
    expect(banner).toHaveAttribute('data-reason', 'direct');
  });

  it('names the running one-click action in the lock banner', () => {
    renderEditor(composition(), true, { running: { kind: 'change_music' } });
    const banner = screen.getByTestId('production-ai-editing');
    expect(banner).toHaveTextContent('Changing the music...');
    expect(banner).toHaveAttribute('data-reason', 'change_music');
  });

  it('shows the audio actions disabled when there are no shots yet', () => {
    renderEditor(composition(), false, {});
    for (const id of ['voiceover', 'music', 'sfx'])
      expect(screen.getByTestId(`production-action-${id}-btn`)).toHaveAccessibleDescription('Add shots first');
  });

  it('shows a shot without a prompt or take with its actions disabled', () => {
    renderEditor({ ...composition(), shots: [{ id: 'shot-1', title: 'Hook', fileIds: [] }] }, false, {});
    expect(screen.getByTestId('production-shot-0-regenerate-btn')).toBeDisabled();
    expect(screen.getByTestId('production-shot-0-animate-btn')).toBeDisabled();
  });

  it('waits for a typed shot prompt or title to save before any AI action', () => {
    renderEditor(
      { ...composition(), shots: [{ id: 'shot-1', title: 'Hook', prompt: 'A runner', voiceLine: 'Go', fileIds: [] }] },
      false,
      {}
    );
    const regenerate = screen.getByTestId('production-shot-0-regenerate-btn');
    const hook = screen.getByTestId('production-hook-variation-btn');
    const music = screen.getByTestId('production-action-music-btn');
    expect(regenerate).toBeEnabled();
    expect(hook).toBeEnabled();

    const prompt = screen.getByTestId('production-shot-0-prompt-input');
    fireEvent.change(prompt, { target: { value: 'A runner at dawn' } });
    expect(regenerate).toBeDisabled();
    expect(hook).toBeDisabled();
    expect(music).toBeDisabled();
    expect(h.blocker.options).toMatchObject({ enableBeforeUnload: true });

    // Typing it back to the saved text (bar a trailing space) leaves nothing to save.
    fireEvent.change(prompt, { target: { value: 'A runner ' } });
    expect(regenerate).toBeEnabled();

    fireEvent.change(screen.getByTestId('production-title-input'), { target: { value: 'Summer ad' } });
    expect(regenerate).toBeDisabled();
    expect(hook).toBeDisabled();
    fireEvent.change(screen.getByTestId('production-title-input'), { target: { value: '' } });
    expect(regenerate).toBeEnabled();
  });

  it('waits for a typed shot title or voice line to save too', () => {
    renderEditor(
      { ...composition(), shots: [{ id: 'shot-1', title: 'Hook', prompt: 'A runner', voiceLine: 'Go', fileIds: [] }] },
      false,
      {}
    );
    const regenerate = screen.getByTestId('production-shot-0-regenerate-btn');
    for (const [field, saved] of [
      ['title', 'Hook'],
      ['voice-line', 'Go'],
    ]) {
      const input = screen.getByTestId(`production-shot-0-${field}-input`);
      fireEvent.change(input, { target: { value: `${saved} now` } });
      expect(regenerate).toHaveAccessibleDescription('Saving your latest edits first');
      fireEvent.change(input, { target: { value: saved } });
      expect(regenerate).toBeEnabled();
    }
  });

  it('names the missing voice line on the voiceover action', () => {
    renderEditor({ ...composition(), shots: [{ id: 'shot-1', title: 'Hook', fileIds: [] }] }, false, {});
    expect(screen.getByTestId('production-action-voiceover-btn')).toHaveAccessibleDescription(
      'Give a shot a voice line first'
    );
  });

  it('turns the AI actions back on once a typed shot prompt or title is saved', async () => {
    vi.useFakeTimers();
    h.updateMutate.mockImplementation((body: { title?: string }, options?: { onSuccess?: (c: unknown) => void }) =>
      options?.onSuccess?.({ title: body.title })
    );
    renderEditor(
      { ...composition(), shots: [{ id: 'shot-1', title: 'Hook', prompt: 'A runner', fileIds: [] }] },
      false,
      {}
    );
    const regenerate = screen.getByTestId('production-shot-0-regenerate-btn');

    const prompt = screen.getByTestId('production-shot-0-prompt-input');
    fireEvent.change(prompt, { target: { value: 'A runner at dawn' } });
    fireEvent.blur(prompt);
    expect(regenerate).toBeDisabled();
    await elapse(FIELD_AUTOSAVE_DELAY_MS);
    expect(regenerate).toBeEnabled();

    const title = screen.getByTestId('production-title-input');
    fireEvent.change(title, { target: { value: 'Summer ad' } });
    expect(regenerate).toBeDisabled();
    fireEvent.blur(title);
    expect(h.updateMutate).toHaveBeenLastCalledWith({ title: 'Summer ad' }, expect.anything());
    expect(regenerate).toBeEnabled();
  });

  it('disables the Direct entry point while locked', () => {
    renderEditor(composition(), true);
    expect(screen.getByTestId('production-direct-btn')).toBeDisabled();
  });

  it('shows no AI banner when unlocked', () => {
    renderEditor(composition());
    expect(screen.queryByTestId('production-ai-editing')).not.toBeInTheDocument();
  });

  it('removes the selected clip from the inspector', () => {
    renderEditor(composition());
    fireEvent.click(screen.getByTestId('production-add-captions-btn'));
    fireEvent.click(screen.getByTestId('production-inspector-remove-btn'));
    expect(clipsIn('captions')).toHaveLength(0);
    expect(screen.queryByTestId('production-inspector-popover')).toBeNull();
  });
});
