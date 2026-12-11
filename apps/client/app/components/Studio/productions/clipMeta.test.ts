import { describe, expect, it } from 'vitest';
import { StudioTimelineSchema, type StudioShot } from '@bike4mind/common';
import { buildClipMeta, friendlyFileName } from './clipMeta';
import type { TimelineFile } from './useTimelineFiles';

const TAKE = 'a'.repeat(24);
const SONG = 'b'.repeat(24);
const VOICE = 'c'.repeat(24);

const timeline = StudioTimelineSchema.parse({
  version: 1,
  durationMs: 6000,
  fps: 30,
  outputs: [{ id: 'wide', aspectRatio: '16:9', width: 1920, height: 1080 }],
  tracks: [
    { id: 'v', kind: 'video', clips: [{ id: 'v1', fileId: TAKE, startMs: 0, durationMs: 2000 }] },
    { id: 'vo', kind: 'voice', clips: [{ id: 'vo1', fileId: VOICE, startMs: 0, durationMs: 2000 }] },
    { id: 'm', kind: 'music', clips: [{ id: 'm1', fileId: SONG, startMs: 0, durationMs: 6000 }] },
    { id: 'c', kind: 'captions', clips: [{ id: 'c1', text: 'Buy now', startMs: 0, durationMs: 1000 }] },
  ],
});

const files = new Map<string, TimelineFile>([
  [TAKE, { id: TAKE, fileName: 'take.png', mediaKind: 'image', url: 'https://cdn.test/take.png' }],
  [SONG, { id: SONG, fileName: 'upbeat_summer-track-1699999999.mp3', mediaKind: 'audio', url: undefined }],
]);

const shots: StudioShot[] = [{ id: 's1', title: 'Hook', fileIds: [TAKE], chosenFileId: TAKE, voiceLine: 'Stay cool' }];

describe('buildClipMeta', () => {
  it('labels each clip kind without raw file names', () => {
    const meta = buildClipMeta(timeline, shots, files);
    expect(meta.get('v1')).toEqual({ label: 'Hook', poster: 'https://cdn.test/take.png' });
    expect(meta.get('vo1')).toEqual({ label: '"Stay cool"' });
    expect(meta.get('m1')).toEqual({ label: 'Upbeat summer track' });
    expect(meta.get('c1')).toEqual({ label: 'Buy now' });
  });

  it('falls back to readable defaults when nothing names a clip', () => {
    const meta = buildClipMeta(timeline, [], new Map());
    expect(meta.get('v1')?.label).toBe('Video clip');
    expect(meta.get('vo1')?.label).toBe('Voiceover');
    expect(meta.get('m1')?.label).toBe('Music');
  });
});

describe('friendlyFileName', () => {
  it('drops the extension and id-like tokens', () => {
    expect(friendlyFileName('hero.mp4')).toBe('Hero');
    expect(friendlyFileName('6f1e2a3b4c5d.mp3')).toBeUndefined();
    expect(friendlyFileName(undefined)).toBeUndefined();
  });
});
