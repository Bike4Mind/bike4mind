// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { StudioTimelineSchema } from '@bike4mind/common';
import TimelinePreview from './TimelinePreview';
import type { PlaybackClock } from './usePlaybackClock';
import type { TimelineFile } from './useProductionEditing';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const FIRST = 'a'.repeat(24);
const LAST = 'b'.repeat(24);

const timeline = StudioTimelineSchema.parse({
  version: 1,
  durationMs: 18_000,
  fps: 30,
  outputs: [{ id: 'wide', aspectRatio: '16:9', width: 1920, height: 1080 }],
  tracks: [
    {
      id: 'video',
      kind: 'video',
      clips: [
        { id: 'first', fileId: FIRST, startMs: 0, durationMs: 15_000 },
        { id: 'last', fileId: LAST, startMs: 15_000, durationMs: 3_000 },
      ],
    },
    {
      id: 'captions',
      kind: 'captions',
      clips: [{ id: 'outro', startMs: 15_000, durationMs: 3_000, text: 'Try it today' }],
    },
  ],
});

const files = new Map<string, TimelineFile>(
  [FIRST, LAST].map(id => [id, { id, fileName: `${id}.png`, mediaKind: 'image', url: `b4m-media://media/x/${id}.png` }])
);

const stoppedAt = (ms: number): PlaybackClock => ({
  isPlaying: false,
  play: () => {},
  pause: () => {},
  seek: () => {},
  getTimeMs: () => ms,
  subscribe: () => () => {},
});

let root: Root | null = null;
let host: HTMLElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

const find = (testId: string) => document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);

describe('TimelinePreview', () => {
  it('keeps the last clip and caption on screen when playback has reached the end', async () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () =>
      root?.render(
        <TimelinePreview
          timeline={timeline}
          output={timeline.outputs[0]}
          files={files}
          clock={stoppedAt(timeline.durationMs)}
          onSourceDuration={() => {}}
        />
      )
    );
    expect(find('production-preview-clip-last')?.dataset.active).toBe('true');
    expect(find('production-preview-clip-last')?.style.opacity).toBe('1');
    expect(find('production-preview-clip-first')?.dataset.active).toBe('false');
    expect(find('production-preview-caption-outro')?.textContent).toBe('Try it today');
  });
});
