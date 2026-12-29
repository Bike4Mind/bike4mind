import { describe, expect, it } from 'vitest';
import { StudioTimelineSchema } from '@bike4mind/common';
import { buildExportPlan, clipPlacement, encodedSize, isShownAt } from './exportPlan';
import { EXPORT_SAMPLE_RATE, mixAudioBlock, type StereoReader } from './mixAudio';

const FILE = 'a'.repeat(24);

const timeline = StudioTimelineSchema.parse({
  version: 1,
  durationMs: 2_000,
  fps: 30,
  outputs: [{ id: 'wide', aspectRatio: '16:9', width: 1920, height: 1080 }],
  tracks: [
    {
      id: 'v',
      kind: 'video',
      clips: [
        { id: 'one', fileId: FILE, startMs: 0, durationMs: 1_010 },
        { id: 'two', fileId: FILE, startMs: 1_010, durationMs: 5_000, volume: 0 },
      ],
    },
    { id: 'off', kind: 'video', enabled: false, clips: [{ id: 'hidden', fileId: FILE, startMs: 0, durationMs: 500 }] },
    {
      id: 'vo',
      kind: 'voice',
      clips: [
        {
          id: 'line',
          fileId: FILE,
          startMs: 500,
          durationMs: 1_000,
          trimStartMs: 250,
          volume: 0.5,
          fadeInMs: 100,
          fadeOutMs: 200,
        },
      ],
    },
    { id: 'cap', kind: 'captions', clips: [{ id: 'text', startMs: 500, durationMs: 500, text: 'Hello' }] },
  ],
});

describe('buildExportPlan', () => {
  const plan = buildExportPlan(timeline);

  it('cuts back-to-back clips on one frame, ends with the timeline and skips disabled tracks', () => {
    expect(plan.totalFrames).toBe(60);
    expect(plan.video.map(({ clip, window }) => [clip.id, window.startFrame, window.endFrame])).toEqual([
      ['one', 0, 30],
      ['two', 30, 60],
    ]);
  });

  it('leaves silent clips out of the sound', () => {
    expect(plan.audio.map(({ clip }) => clip.id)).toEqual(['one', 'line']);
  });

  it('shows a caption for exactly its own frames', () => {
    const [caption] = plan.captions;
    expect([14, 15, 29, 30].map(frame => isShownAt(caption, frame))).toEqual([false, true, true, false]);
  });
});

describe('clipPlacement', () => {
  const source = { width: 1280, height: 720 };

  it.each([
    ['16:9', { width: 1920, height: 1080 }, { x: 0, width: 1280 }, { width: 1920, height: 1080 }],
    ['9:16', { width: 1080, height: 1920 }, { x: 437.5, width: 405 }, { width: 1080, height: 607.5 }],
    ['1:1', { width: 1080, height: 1080 }, { x: 280, width: 720 }, { width: 1080, height: 607.5 }],
    ['4:5', { width: 1080, height: 1350 }, { x: 352, width: 576 }, { width: 1080, height: 607.5 }],
  ] as const)('crops to fill and letterboxes to fit at %s', (aspect, frame, cropped, fitted) => {
    const cover = clipPlacement({ fileId: FILE, fit: 'cover' }, aspect, source, frame);
    expect(cover.from).toMatchObject({ ...cropped, y: 0, height: 720 });
    expect(cover.to).toEqual({ x: 0, y: 0, ...frame });
    const contain = clipPlacement({ fileId: FILE, fit: 'contain' }, aspect, source, frame);
    expect(contain.from).toEqual({ x: 0, y: 0, ...source });
    expect(contain.to).toEqual({ x: 0, y: (frame.height - fitted.height) / 2, ...fitted });
  });

  it('uses the crop saved for that aspect ratio only', () => {
    const clip = { fileId: FILE, fit: 'cover' as const, crop: { '1:1': { x: 0, y: 0, width: 0.5, height: 0.5 } } };
    expect(clipPlacement(clip, '1:1', source, { width: 1080, height: 1080 }).from).toEqual({
      x: 140,
      y: 0,
      width: 360,
      height: 360,
    });
    expect(clipPlacement(clip, '16:9', source, { width: 1920, height: 1080 }).from.width).toBe(1280);
  });

  it('shows a clip made here whole over a backdrop, unless it fits or was cropped by the user', () => {
    const fileId = `local_${'1'.repeat(32)}.mp4`;
    const tall = { width: 1080, height: 1920 };
    expect(clipPlacement({ fileId, fit: 'cover' }, '9:16', source, tall)).toEqual({
      from: { x: 0, y: 0, ...source },
      to: { x: 0, y: 656.25, width: 1080, height: 607.5 },
      backdrop: true,
    });
    const same = clipPlacement({ fileId, fit: 'cover' }, '16:9', source, { width: 1920, height: 1080 });
    expect(same).not.toHaveProperty('backdrop');
    const crop = { '9:16': { x: 0, y: 0, width: 0.5, height: 1 } };
    const cropped = clipPlacement({ fileId, fit: 'cover', crop }, '9:16', source, tall);
    expect(cropped).not.toHaveProperty('backdrop');
    expect(cropped.to).toEqual({ x: 0, y: 0, ...tall });
    expect(clipPlacement({ fileId, fit: 'contain' }, '9:16', source, tall)).not.toHaveProperty('backdrop');
  });

  it('rounds an odd edge down for the encoder', () => {
    expect(encodedSize({ width: 1081, height: 1920 })).toEqual({ width: 1080, height: 1920 });
  });
});

describe('mixAudioBlock', () => {
  const steady =
    (value: number): StereoReader['read'] =>
    async (start, end) => [new Float32Array(end - start).fill(value), new Float32Array(end - start).fill(value)];
  const line = buildExportPlan(timeline).audio[1];
  const at = (ms: number) => (ms * EXPORT_SAMPLE_RATE) / 1000;

  it('plays a clip at its time, volume and fades', async () => {
    const [left, right] = await mixAudioBlock(
      [{ ...line, reader: { sampleRate: EXPORT_SAMPLE_RATE, read: steady(1) } }],
      0,
      at(2_000)
    );
    expect(left[at(500) - 1]).toBe(0);
    expect(left[at(550)]).toBeCloseTo(0.25);
    expect(left[at(1_000)]).toBeCloseTo(0.5);
    expect(left[at(1_400)]).toBeCloseTo(0.25);
    expect(left[at(1_500)]).toBe(0);
    expect(right).toEqual(left);
  });

  it('reads from the trim point at the source rate, the same across block edges', async () => {
    const ramp: StereoReader = {
      sampleRate: 24_000,
      read: async (start, end) => {
        const samples = Float32Array.from({ length: end - start }, (_value, i) => (start + i) / 100_000);
        return [samples, samples];
      },
    };
    const input = { ...line, reader: ramp };
    const [whole] = await mixAudioBlock([input], 0, at(2_000));
    expect(whole[at(1_000)]).toBeCloseTo((0.75 * 24_000 * 0.5) / 100_000, 5);
    const [second] = await mixAudioBlock([input], at(1_000), at(1_000));
    expect(second).toEqual(whole.slice(at(1_000)));
  });

  it('sums overlapping sounds and limits the peak', async () => {
    const reader = { sampleRate: EXPORT_SAMPLE_RATE, read: steady(0.6) };
    const [quiet] = await mixAudioBlock(
      [line, line].map(placed => ({ ...placed, reader })),
      at(1_000),
      1
    );
    expect(quiet[0]).toBeCloseTo(0.6);
    const [loud] = await mixAudioBlock(
      [line, line, line, line].map(placed => ({ ...placed, reader })),
      at(1_000),
      1
    );
    expect(loud[0]).toBe(1);
  });
});
