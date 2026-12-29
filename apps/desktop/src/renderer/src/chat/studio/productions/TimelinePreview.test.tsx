// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { StudioTimelineSchema } from '@bike4mind/common';
import { clipPlacement } from './localExport/exportPlan';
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

describe('framing a clip in another shape', () => {
  const LOCAL = `local_${'1'.repeat(32)}.png`;
  const WIDE = { width: 1920, height: 1080 };
  const TALL = { width: 1080, height: 1920 };
  const crop = { '9:16': { x: 0.5, y: 0, width: 0.3, height: 1 } };

  async function show(clip: object, options: { source?: typeof WIDE; variants?: TimelineFile['variants'] } = {}) {
    const { source = WIDE, variants } = options;
    const tall = StudioTimelineSchema.parse({
      version: 1,
      durationMs: 4_000,
      fps: 30,
      outputs: [{ id: 'tall', aspectRatio: '9:16', ...TALL }],
      tracks: [{ id: 'v', kind: 'video', clips: [{ id: 'one', startMs: 0, durationMs: 4_000, ...clip }] }],
    });
    const track = tall.tracks[0]!;
    if (track.kind !== 'video') throw new Error('expected a video track');
    const [parsed] = track.clips;
    const { fileId } = parsed!;
    const file: TimelineFile = {
      id: fileId,
      fileName: 'x',
      mediaKind: 'image',
      url: 'own',
      ...(variants && { variants }),
    };
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () =>
      root?.render(
        <TimelinePreview
          timeline={tall}
          output={tall.outputs[0]}
          files={new Map([[fileId, file]])}
          clock={stoppedAt(0)}
          onSourceDuration={() => {}}
        />
      )
    );
    const image = find('production-preview-clip-one')!.querySelector('img')!;
    Object.defineProperties(image, {
      naturalWidth: { value: source.width },
      naturalHeight: { value: source.height },
    });
    await act(async () => void image.dispatchEvent(new Event('load')));
    return {
      src: image.getAttribute('src'),
      fit: image.style.objectFit,
      backdrop: find('production-preview-backdrop') !== null,
      exported: clipPlacement(parsed!, '9:16', source, TALL),
    };
  }

  it('shows a local clip whole over a backdrop, as the export does', async () => {
    const { fit, backdrop, exported } = await show({ fileId: LOCAL });
    expect({ fit, backdrop }).toEqual({ fit: 'contain', backdrop: true });
    expect(exported.backdrop).toBe(true);
  });

  it.each([
    ['a Library clip', { fileId: FIRST }, 'cover'],
    ['a local clip the user cropped', { fileId: LOCAL, crop }, 'fill'],
    ['a local clip set to fit', { fileId: LOCAL, fit: 'contain' }, 'contain'],
  ])('keeps the framing of %s, as the export does', async (_what, clip, expected) => {
    const { fit, backdrop, exported } = await show(clip);
    expect({ fit, backdrop }).toEqual({ fit: expected, backdrop: false });
    expect(exported.backdrop).toBeUndefined();
  });

  it('plays the version made for the shape, edge to edge', async () => {
    const shown = await show({ fileId: LOCAL }, { source: TALL, variants: { '9:16': 'tall', '16:9': 'own' } });
    expect(shown).toMatchObject({ src: 'tall', fit: 'cover', backdrop: false });
    expect(shown.exported.backdrop).toBeUndefined();
  });

  it('offers a crop of the original when the preview opened on its matching variant', async () => {
    const fileId = `local_${'2'.repeat(32)}.mp4`;
    const vertical = StudioTimelineSchema.parse({
      ...timeline,
      outputs: [{ id: 'tall', aspectRatio: '9:16', ...TALL }],
      tracks: [{ id: 'v', kind: 'video', clips: [{ id: 'one', startMs: 0, durationMs: 4000, fileId }] }],
    });
    const media: TimelineFile = {
      id: fileId,
      fileName: 'Wide',
      mediaKind: 'video',
      url: 'original.mp4',
      variants: { '9:16': 'vertical.mp4' },
    };
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () =>
      root?.render(
        <TimelinePreview
          timeline={vertical}
          output={vertical.outputs[0]}
          files={new Map([[fileId, media]])}
          clock={stoppedAt(0)}
          onSourceDuration={() => {}}
          selectedClipId="one"
          onCropChange={() => {}}
        />
      )
    );

    const original = find('production-preview-reframe-source');
    expect(original?.getAttribute('src')).toBe('original.mp4');
    expect(find('production-preview-clip-one')?.querySelector('video')?.getAttribute('src')).toBe('vertical.mp4');
    if (!original) throw new Error('Missing original video metadata loader');
    Object.defineProperties(original, {
      videoWidth: { value: WIDE.width },
      videoHeight: { value: WIDE.height },
    });
    await act(async () => original.dispatchEvent(new Event('loadedmetadata')));
    expect(find('production-preview-reframe-toggle')).not.toBeNull();
  });

  it("plays the clip's own file when the user cropped it", async () => {
    expect((await show({ fileId: LOCAL, crop }, { variants: { '9:16': 'tall' } })).src).toBe('own');
  });
});
