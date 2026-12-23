import { crc32 } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { hasSceneMark, markSceneKeyFrame } from './sceneMark';
import { tinyPng } from './tinyPng.testUtil';

describe('sceneMark', () => {
  const origin = { productionId: 'p1', shotId: 's1' };

  it('tags a PNG after its header with a valid text chunk, once', () => {
    const png = tinyPng();
    expect(hasSceneMark(png, origin)).toBe(false);
    const marked = markSceneKeyFrame(png, origin);
    expect(hasSceneMark(marked, origin)).toBe(true);
    expect(marked.subarray(0, 33).equals(png.subarray(0, 33))).toBe(true);
    expect(marked.toString('latin1', 37, 41)).toBe('tEXt');
    const length = marked.readUInt32BE(33);
    expect(marked.readUInt32BE(41 + length)).toBe(crc32(marked.subarray(37, 41 + length)));
    expect(markSceneKeyFrame(marked, origin)).toBe(marked);
    expect(hasSceneMark(marked, { ...origin, productionId: 'p2' })).toBe(false);
    expect(hasSceneMark(marked, { ...origin, shotId: 's2' })).toBe(false);
    expect(hasSceneMark(marked.subarray(0, 41 + length), origin)).toBe(false);
  });

  it('leaves anything but a PNG alone', () => {
    const text = Buffer.from('png');
    expect(markSceneKeyFrame(text, origin)).toBe(text);
    expect(hasSceneMark(text, origin)).toBe(false);
  });
});
