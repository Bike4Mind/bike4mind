import { crc32 } from 'node:zlib';

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const KEYWORD = 'b4m-scene-keyframe';
// The signature (8) and the IHDR chunk (4 length + 4 type + 13 data + 4 crc), which must stay first.
const AFTER_IHDR = 33;

const isPng = (bytes: Buffer): boolean =>
  bytes.length > AFTER_IHDR && bytes.subarray(0, 8).equals(SIGNATURE) && bytes.toString('latin1', 12, 16) === 'IHDR';

/** Whether a PNG carries the tag markSceneKeyFrame writes, whatever the file is named. */
export function hasSceneMark(bytes: Uint8Array): boolean {
  const png = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (!isPng(png)) return false;
  const tag = `${KEYWORD}\0`;
  for (let at = 8; at + 8 <= png.length;) {
    const length = png.readUInt32BE(at);
    const type = png.toString('latin1', at + 4, at + 8);
    if (type === 'tEXt' && length >= tag.length && png.toString('latin1', at + 8, at + 8 + tag.length) === tag) {
      return true;
    }
    if (type === 'IEND') return false;
    at += length + 12;
  }
  return false;
}

/**
 * Tags a key frame rendered from a scene inside its own bytes, so the clip step knows it again after an upload under
 * any file name and renders the scene instead of animating the still. Anything but a PNG is returned unchanged.
 */
export function markSceneKeyFrame(png: Buffer): Buffer {
  if (!isPng(png) || hasSceneMark(png)) return png;
  const body = Buffer.from(`tEXt${KEYWORD}\x001`, 'latin1');
  const chunk = Buffer.alloc(body.length + 8);
  chunk.writeUInt32BE(body.length - 4, 0);
  body.copy(chunk, 4);
  chunk.writeUInt32BE(crc32(body), body.length + 4);
  return Buffer.concat([png.subarray(0, AFTER_IHDR), chunk, png.subarray(AFTER_IHDR)]);
}
