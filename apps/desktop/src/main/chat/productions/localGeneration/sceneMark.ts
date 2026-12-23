import { createHash } from 'node:crypto';
import { crc32 } from 'node:zlib';
import type { LocalGenerationRequest } from './LocalGenerator';

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const KEYWORD = 'b4m-scene-keyframe';
// The signature (8) and the IHDR chunk (4 length + 4 type + 13 data + 4 crc), which must stay first.
const AFTER_IHDR = 33;

const isPng = (bytes: Buffer): boolean =>
  bytes.length > AFTER_IHDR && bytes.subarray(0, 8).equals(SIGNATURE) && bytes.toString('latin1', 12, 16) === 'IHDR';

export type SceneOrigin = Pick<LocalGenerationRequest, 'productionId' | 'shotId'>;

/** Store the origin without embedding production and shot IDs in an exported image. */
const sceneTag = ({ productionId, shotId }: SceneOrigin) =>
  Buffer.from(
    `${KEYWORD}\0v2:${createHash('sha256')
      .update(JSON.stringify([productionId, shotId]))
      .digest('hex')}`,
    'latin1'
  );

/** Whether a PNG is a key frame rendered for this production and shot. */
export function hasSceneMark(png: Buffer, origin: SceneOrigin): boolean {
  if (!origin.shotId || !isPng(png)) return false;
  const tag = sceneTag(origin);
  for (let at = 8; at + 8 <= png.length;) {
    const length = png.readUInt32BE(at);
    const dataEnd = at + 8 + length;
    if (dataEnd + 4 > png.length) return false;
    const type = png.toString('latin1', at + 4, at + 8);
    if (
      type === 'tEXt' &&
      length === tag.length &&
      png.subarray(at + 8, dataEnd).equals(tag) &&
      crc32(png.subarray(at + 4, dataEnd)) === png.readUInt32BE(dataEnd)
    ) {
      return true;
    }
    if (type === 'IEND') return false;
    at = dataEnd + 4;
  }
  return false;
}

/**
 * Tags a key frame rendered from a scene inside its own bytes, so the clip step knows it again after an upload under
 * any file name and renders the scene instead of animating the still. Anything but a PNG is returned unchanged.
 */
export function markSceneKeyFrame(png: Buffer, origin: SceneOrigin): Buffer {
  if (!origin.shotId || !isPng(png) || hasSceneMark(png, origin)) return png;
  const body = Buffer.concat([Buffer.from('tEXt', 'latin1'), sceneTag(origin)]);
  const chunk = Buffer.alloc(body.length + 8);
  chunk.writeUInt32BE(body.length - 4, 0);
  body.copy(chunk, 4);
  chunk.writeUInt32BE(crc32(body), body.length + 4);
  return Buffer.concat([png.subarray(0, AFTER_IHDR), chunk, png.subarray(AFTER_IHDR)]);
}
