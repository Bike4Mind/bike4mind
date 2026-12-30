import { describe, expect, it } from 'vitest';
import { defaultStudioTimeline, type StudioCompositionResponse } from '@bike4mind/common';
import { posterFileId } from './productionPoster';

const [TAKE_A, TAKE_B, CLIP_B, PRODUCT, KIT] = ['a', 'b', 'c', 'd', 'e'].map(c => c.repeat(24));
const LOCAL = `local_${'1'.repeat(32)}.png`;

const shot = (id: string, chosenFileId: string, clipFileId?: string) => ({
  id,
  title: id,
  fileIds: [chosenFileId],
  chosenFileId,
  clipFileId,
});

const production = (over: Partial<StudioCompositionResponse> = {}, clipFileIds: string[] = []) => {
  const timeline = defaultStudioTimeline('ad_campaign');
  return {
    shots: [],
    brief: {},
    brandKit: { colors: [], productFileIds: [] },
    timeline: {
      ...timeline,
      tracks: timeline.tracks.map(track =>
        track.kind === 'video'
          ? {
              ...track,
              // Stored out of order: the earliest start wins, not the first entry.
              clips: clipFileIds.map((fileId, index) => ({ id: `c${index}`, fileId, startMs: 1000 - index })),
            }
          : track
      ),
    },
    ...over,
  } as unknown as StudioCompositionResponse;
};

describe('posterFileId', () => {
  it('takes the chosen take of the shot behind the earliest video clip', () => {
    const shots = [shot('1', TAKE_A), shot('2', TAKE_B, CLIP_B)];
    expect(posterFileId(production({ shots }, [TAKE_A, CLIP_B]))).toBe(TAKE_B);
  });

  it('falls back to a chosen take, then the product photo, then the first brand kit product', () => {
    const brandKit = { colors: [], productFileIds: [KIT] };
    const brief = { productFileId: PRODUCT };
    expect(posterFileId(production({ shots: [shot('1', TAKE_A)], brief, brandKit }))).toBe(TAKE_A);
    expect(posterFileId(production({ brief, brandKit }))).toBe(PRODUCT);
    expect(posterFileId(production({ brandKit }))).toBe(KIT);
    expect(posterFileId(production())).toBeNull();
  });

  it('passes over files kept only on a desktop', () => {
    const shots = [shot('1', LOCAL), shot('2', TAKE_B)];
    expect(posterFileId(production({ shots }, [LOCAL]))).toBe(TAKE_B);
    expect(posterFileId(production({ shots: [shot('1', LOCAL)] }, [LOCAL]))).toBeNull();
    const brandKit = { colors: [], productFileIds: [LOCAL, KIT] };
    expect(posterFileId(production({ shots: [shot('1', LOCAL)], brandKit }, [LOCAL]))).toBe(KIT);
  });
});
