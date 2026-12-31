// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultStudioTimeline, type StudioTimeline } from '@bike4mind/common';
import type { ProductionsResult } from '@shared/productions';
import { addCaptionClip } from './timelineEdits';
import { SAVE_DEBOUNCE_MS, useTimelineAutosave } from './useAutosave';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const CONTEXT = {};
const stored: StudioTimeline = { ...defaultStudioTimeline('blank'), tracks: [] };
const withCaption = (text: string) => addCaptionClip(stored, text).timeline;

type Props = { draft: StudioTimeline; paused: boolean };

const send = vi.fn<(timeline: StudioTimeline) => Promise<ProductionsResult<unknown>>>();
const onExitError = vi.fn<(message: string) => void>();
let root: Root | null = null;

function renderAutosave(paused = false, baseline = stored) {
  const result: { current: ReturnType<typeof useTimelineAutosave> | null } = { current: null };
  function Harness({ draft, paused: isPaused }: Props) {
    result.current = useTimelineAutosave(draft, baseline, CONTEXT, send, { paused: isPaused, onExitError });
    return null;
  }
  const host = document.createElement('div');
  root = createRoot(host);
  act(() => root?.render(<Harness draft={baseline} paused={paused} />));
  return {
    status: () => result.current?.status.kind,
    unsaveable: () => result.current?.unsaveable,
    rerender: (props: Props) => act(() => root?.render(<Harness {...props} />)),
    unmount: () => {
      act(() => root?.unmount());
      root = null;
    },
  };
}

const sentTexts = () =>
  send.mock.calls.map(([timeline]) => {
    const track = timeline.tracks[0];
    return track?.kind === 'captions' ? track.clips[0].text : null;
  });

const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const saved = async (): Promise<ProductionsResult<unknown>> => ({ ok: true, value: null });

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  send.mockImplementation(saved);
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  vi.useRealTimers();
});

describe('useTimelineAutosave', () => {
  it('saves a valid edit once after the pause and reports it saved', async () => {
    const view = renderAutosave();
    expect(view.status()).toBe('saved');
    view.rerender({ draft: withCaption('One'), paused: false });
    expect(view.status()).toBe('pending');
    await advance(SAVE_DEBOUNCE_MS / 2);
    expect(send).not.toHaveBeenCalled();
    await advance(SAVE_DEBOUNCE_MS);
    expect(send).toHaveBeenCalledTimes(1);
    expect(view.status()).toBe('saved');
  });

  it('holds a newer edit until the save in flight lands, then sends the newer draft', async () => {
    let land!: (result: ProductionsResult<unknown>) => void;
    send.mockImplementationOnce(() => new Promise(resolve => (land = resolve)));
    const view = renderAutosave();
    view.rerender({ draft: withCaption('One'), paused: false });
    await advance(SAVE_DEBOUNCE_MS);
    expect(send).toHaveBeenCalledTimes(1);
    view.rerender({ draft: withCaption('Two'), paused: false });
    await advance(SAVE_DEBOUNCE_MS * 2);
    expect(send).toHaveBeenCalledTimes(1);

    await act(async () => land({ ok: true, value: null }));
    await advance(SAVE_DEBOUNCE_MS + 50);
    expect(sentTexts()).toEqual(['One', 'Two']);
    expect(view.status()).toBe('saved');
  });

  it('sends a pending edit when the editor unmounts', async () => {
    const view = renderAutosave();
    view.rerender({ draft: withCaption('Leaving'), paused: false });
    view.unmount();
    await advance(50);
    expect(sentTexts()).toEqual(['Leaving']);
    expect(onExitError).not.toHaveBeenCalled();
  });

  it('reports a failed save on the way out, since the editor is gone', async () => {
    send.mockResolvedValue({ ok: false, error: { kind: 'failed', message: 'offline' } });
    const view = renderAutosave();
    view.rerender({ draft: withCaption('Leaving'), paused: false });
    view.unmount();
    await advance(50);
    expect(onExitError).toHaveBeenCalledWith('Your last edit was not saved: offline');
  });

  it('shows a failed save and does not retry the same draft', async () => {
    send.mockResolvedValue({ ok: false, error: { kind: 'failed', message: 'nope' } });
    const view = renderAutosave();
    view.rerender({ draft: withCaption('One'), paused: false });
    await advance(SAVE_DEBOUNCE_MS + 50);
    expect(view.status()).toBe('error');
    await advance(SAVE_DEBOUNCE_MS * 3);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('does not save a draft the validator rejects, even on unmount, and flags it unsaveable', async () => {
    const overlapping = addCaptionClip(withCaption('One'), 'Two').timeline;
    const track = overlapping.tracks[0];
    if (track.kind !== 'captions') throw new Error('expected a captions track');
    track.clips[1] = { ...track.clips[1], startMs: 1_000 };
    const view = renderAutosave();
    view.rerender({ draft: overlapping, paused: false });
    expect(view.status()).toBe('invalid');
    expect(view.unsaveable()).toBe(true);
    view.unmount();
    await advance(SAVE_DEBOUNCE_MS * 2);
    expect(send).not.toHaveBeenCalled();
  });

  it('warns about a locked timeline only when the user edited it', () => {
    const overlapping = addCaptionClip(withCaption('One'), 'Two').timeline;
    const track = overlapping.tracks[0];
    if (track.kind !== 'captions') throw new Error('expected a captions track');
    track.clips[1] = { ...track.clips[1], startMs: 1_000 };
    const view = renderAutosave(true, overlapping);
    expect(view.status()).toBe('saved');
    view.rerender({ draft: { ...overlapping, durationMs: overlapping.durationMs + 1 }, paused: true });
    expect(view.status()).toBe('invalid');
  });

  it('sends nothing while paused, not even on unmount, so a draft cannot overwrite an AI action', async () => {
    const view = renderAutosave();
    view.rerender({ draft: withCaption('Mine'), paused: true });
    await advance(SAVE_DEBOUNCE_MS * 3);
    expect(send).not.toHaveBeenCalled();
    view.unmount();
    await advance(200);
    expect(send).not.toHaveBeenCalled();
  });

  it('drops a pending edit when paused inside the pause', async () => {
    const view = renderAutosave();
    view.rerender({ draft: withCaption('Mine'), paused: false });
    await advance(SAVE_DEBOUNCE_MS - 100);
    view.rerender({ draft: withCaption('Mine'), paused: true });
    await advance(SAVE_DEBOUNCE_MS);
    view.unmount();
    await advance(200);
    expect(send).not.toHaveBeenCalled();
  });
});
