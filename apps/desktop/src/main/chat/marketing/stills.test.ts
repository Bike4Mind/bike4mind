import { describe, expect, it } from 'vitest';
import {
  assertStillFormat,
  isStillComposition,
  pngSize,
  readStillLayout,
  snapshotFileName,
  stillFrameTimes,
} from './stills';

const root = (attributes: string) => `<div id="root" data-composition-id="main" ${attributes}></div>`;

describe('readStillLayout', () => {
  it('reads the aspect from the root size and the frame count from its duration', () => {
    expect(readStillLayout(root('data-post="still" data-width="1080" data-height="1080" data-duration="1"'))).toEqual({
      aspect: '1:1',
      frames: 1,
    });
    expect(readStillLayout(root('data-post="still" data-width="1080" data-height="1350" data-duration="4"'))).toEqual({
      aspect: '4:5',
      frames: 4,
    });
  });

  it('refuses a composition that is not marked as stills, an unknown size and a bad frame count', () => {
    expect(() => readStillLayout(root('data-width="1080" data-height="1080" data-duration="1"'))).toThrow(
      /not marked as stills/
    );
    expect(() =>
      readStillLayout(root('data-post="still" data-width="1080" data-height="1920" data-duration="1"'))
    ).toThrow(/1080x1080/);
    for (const duration of ['0', '1.5', '5']) {
      expect(() =>
        readStillLayout(root(`data-post="still" data-width="1080" data-height="1350" data-duration="${duration}"`))
      ).toThrow(/frame count/);
    }
  });

  it('ignores a marker spelled only in a comment', () => {
    const html = `<!-- data-post="still" -->${root('data-width="1080" data-height="1080" data-duration="1"')}`;
    expect(isStillComposition(html)).toBe(false);
  });
});

describe('assertStillFormat', () => {
  it('accepts an image at either aspect and a carousel of 2 to 4 frames at 4:5', () => {
    expect(() => assertStillFormat({ aspect: '1:1', frames: 1 }, 'image')).not.toThrow();
    expect(() => assertStillFormat({ aspect: '4:5', frames: 1 }, 'image')).not.toThrow();
    expect(() => assertStillFormat({ aspect: '4:5', frames: 2 }, 'carousel')).not.toThrow();
  });

  it('refuses a multi-frame image, a one-frame carousel and a square carousel', () => {
    expect(() => assertStillFormat({ aspect: '1:1', frames: 2 }, 'image')).toThrow(/one frame/);
    expect(() => assertStillFormat({ aspect: '4:5', frames: 1 }, 'carousel')).toThrow(/single frame/);
    expect(() => assertStillFormat({ aspect: '1:1', frames: 3 }, 'carousel')).toThrow(/4:5/);
  });
});

describe('frame timing and files', () => {
  it('captures each frame at the middle of its second, named as snapshot --keep names it', () => {
    expect(stillFrameTimes(3)).toEqual([0.5, 1.5, 2.5]);
    expect(stillFrameTimes(1).map(snapshotFileName)).toEqual(['at-0.5s.png']);
  });

  it('reads a PNG size and rejects other bytes', () => {
    const png = Buffer.alloc(24);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
    png.write('IHDR', 12, 'latin1');
    png.writeUInt32BE(1080, 16);
    png.writeUInt32BE(1350, 20);
    expect(pngSize(png)).toEqual({ width: 1080, height: 1350 });
    expect(pngSize(Buffer.from('not a png at all, really not'))).toBeUndefined();
  });
});
