import { crc32 } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { hasSceneMark, markSceneKeyFrame } from './sceneMark';
import { tinyPng } from './tinyPng.testUtil';

describe('sceneMark', () => {
  it('tags a PNG after its header with a valid text chunk, once', () => {
    const png = tinyPng();
    expect(hasSceneMark(png)).toBe(false);
    const marked = markSceneKeyFrame(png);
    expect(hasSceneMark(marked)).toBe(true);
    expect(marked.subarray(0, 33).equals(png.subarray(0, 33))).toBe(true);
    expect(marked.toString('latin1', 37, 41)).toBe('tEXt');
    const length = marked.readUInt32BE(33);
    expect(marked.readUInt32BE(41 + length)).toBe(crc32(marked.subarray(37, 41 + length)));
    expect(markSceneKeyFrame(marked)).toBe(marked);
    expect(hasSceneMark(new Uint8Array(marked))).toBe(true);
  });

  it('leaves anything but a PNG alone', () => {
    const text = Buffer.from('png');
    expect(markSceneKeyFrame(text)).toBe(text);
    expect(hasSceneMark(text)).toBe(false);
  });
});
