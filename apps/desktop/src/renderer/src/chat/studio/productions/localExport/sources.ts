import {
  ADTS,
  AudioSampleSink,
  CustomSource,
  FLAC,
  Input,
  MATROSKA,
  MP3,
  MP4,
  OGG,
  QTFF,
  VideoSampleSink,
  WAVE,
  WEBM,
  type AudioSample,
} from 'mediabunny';
import type { StudioPixelSize } from '@bike4mind/common';
import {
  PRODUCTION_EXPORT_MAX_TRANSFER_BYTES,
  type ProductionExportBridge,
  type ProductionExportSource,
} from '@shared/productionExport';
import type { clipPlacement } from './exportPlan';
import type { StereoBlock, StereoReader } from './mixAudio';

/** A failure whose message is fit to show the user. */
export class ExportError extends Error {}

type ReadBridge = Pick<ProductionExportBridge, 'read'>;
type Placement = ReturnType<typeof clipPlacement>;

// Container times are rounded, so a frame's own timestamp can land a hair after the time asked for.
const TIMESTAMP_SLACK_S = 0.001;

async function readBytes(
  bridge: ReadBridge,
  fileId: string,
  start: number,
  end: number
): Promise<Uint8Array<ArrayBuffer>> {
  const bytes = new Uint8Array(end - start);
  for (let at = start; at < end; at += PRODUCTION_EXPORT_MAX_TRANSFER_BYTES) {
    bytes.set(await bridge.read(fileId, at, Math.min(end, at + PRODUCTION_EXPORT_MAX_TRANSFER_BYTES)), at - start);
  }
  return bytes;
}

const openInput = (bridge: ReadBridge, fileId: string, source: ProductionExportSource) =>
  new Input({
    formats: [MP4, QTFF, WEBM, MATROSKA, MP3, WAVE, OGG, FLAC, ADTS],
    source: new CustomSource({
      getSize: () => source.size,
      read: (start, end) => readBytes(bridge, fileId, start, end),
      prefetchProfile: 'fileSystem',
      handleUnhandledError: error => console.error('Reading an export source failed', error),
    }),
  });

/** One clip's picture. `drawNext` is called once per output frame of the clip, in order. */
export interface PictureReader {
  size: StudioPixelSize;
  drawNext(context: OffscreenCanvasRenderingContext2D, placement: Placement): Promise<void>;
  close(): void;
}

type PictureTiming = { trimStartSec: number; frames: number; fps: number };

export async function openPicture(
  bridge: ReadBridge,
  fileId: string,
  source: ProductionExportSource,
  timing: PictureTiming
): Promise<PictureReader> {
  return source.kind === 'image'
    ? openImage(await readBytes(bridge, fileId, 0, source.size), source.mimeType, timing.fps)
    : openVideo(openInput(bridge, fileId, source), timing);
}

async function openVideo(input: Input, { trimStartSec, frames, fps }: PictureTiming): Promise<PictureReader> {
  try {
    const track = await input.getPrimaryVideoTrack();
    if (!track || !(await track.canDecode())) throw new ExportError('A video clip could not be read on this computer.');
    const size = { width: await track.getDisplayWidth(), height: await track.getDisplayHeight() };
    const first = await track.getFirstTimestamp();
    const times = function* () {
      for (let frame = 0; frame < frames; frame++)
        yield Math.max(first, trimStartSec + frame / fps) + TIMESTAMP_SLACK_S;
    };
    // Past the source's end this keeps answering its last frame, as the preview's video element does.
    const samples = new VideoSampleSink(track).samplesAtTimestamps(times());
    return {
      size,
      async drawNext(context, { from, to }) {
        const { value: sample } = await samples.next();
        if (!sample) return;
        try {
          sample.draw(context, from.x, from.y, from.width, from.height, to.x, to.y, to.width, to.height);
        } finally {
          sample.close();
        }
      },
      close() {
        void samples.return().catch(() => {});
        input.dispose();
      },
    };
  } catch (error) {
    input.dispose();
    throw error;
  }
}

const drawImage = (context: OffscreenCanvasRenderingContext2D, image: CanvasImageSource, { from, to }: Placement) =>
  context.drawImage(image, from.x, from.y, from.width, from.height, to.x, to.y, to.width, to.height);

async function openImage(bytes: Uint8Array<ArrayBuffer>, mimeType: string, fps: number): Promise<PictureReader> {
  if (mimeType === 'image/gif' || mimeType === 'image/webp') {
    const animated = await openAnimatedImage(bytes, mimeType, fps);
    if (animated) return animated;
  }
  const image = await createImageBitmap(new Blob([bytes], { type: mimeType })).catch(() => {
    throw new ExportError('An image clip could not be read on this computer.');
  });
  return {
    size: { width: image.width, height: image.height },
    drawNext: async (context, placement) => drawImage(context, image, placement),
    close: () => image.close(),
  };
}

async function openAnimatedImage(
  bytes: Uint8Array<ArrayBuffer>,
  type: string,
  fps: number
): Promise<PictureReader | null> {
  const decoder = new ImageDecoder({ data: bytes, type });
  try {
    await decoder.completed;
    const track = decoder.tracks.selectedTrack;
    if (!track?.animated || track.frameCount < 2) {
      decoder.close();
      return null;
    }
    const { frameCount } = track;
    const lastIndex = (track.repetitionCount + 1) * frameCount - 1;
    let index = 0;
    let { image } = await decoder.decode({ frameIndex: 0 });
    let shownUntilUs = image.duration ?? 0;
    let drawn = 0;
    return {
      size: { width: image.displayWidth, height: image.displayHeight },
      async drawNext(context, placement) {
        const nowUs = (drawn++ * 1_000_000) / fps;
        while (nowUs >= shownUntilUs && index < lastIndex) {
          index++;
          image.close();
          ({ image } = await decoder.decode({ frameIndex: index % frameCount }));
          // A zero duration would spin through the whole loop.
          shownUntilUs += Math.max(10_000, image.duration ?? 0);
        }
        drawImage(context, image, placement);
      },
      close() {
        image.close();
        decoder.close();
      },
    };
  } catch {
    decoder.close();
    return null;
  }
}

export type SoundReader = StereoReader & { close(): void };

/** One clip's sound from `trimStartSec`, or null when the source has none. */
export async function openSound(
  bridge: ReadBridge,
  fileId: string,
  source: ProductionExportSource,
  trimStartSec: number
): Promise<SoundReader | null> {
  if (source.kind === 'image') return null;
  const input = openInput(bridge, fileId, source);
  try {
    const track = await input.getPrimaryAudioTrack();
    if (!track) {
      input.dispose();
      return null;
    }
    if (!(await track.canDecode())) throw new ExportError('A sound clip could not be read on this computer.');
    const sampleRate = await track.getSampleRate();
    const samples = new AudioSampleSink(track).samples(trimStartSec);
    const close = () => {
      void samples.return().catch(() => {});
      input.dispose();
    };
    return { sampleRate, read: forwardReader(samples, sampleRate), close };
  } catch (error) {
    input.dispose();
    throw error;
  }
}

type DecodedChunk = { start: number; end: number; channels: StereoBlock };

function forwardReader(samples: AsyncIterator<AudioSample, void>, sampleRate: number): StereoReader['read'] {
  let chunks: DecodedChunk[] = [];
  let decodedTo = -Infinity;
  return async (start, end) => {
    while (decodedTo < end) {
      const { value: sample } = await samples.next();
      if (!sample) {
        decodedTo = Infinity;
        break;
      }
      const chunkStart = Math.round(sample.timestamp * sampleRate);
      decodedTo = chunkStart + sample.numberOfFrames;
      chunks.push({ start: chunkStart, end: decodedTo, channels: toStereo(sample) });
      sample.close();
    }
    chunks = chunks.filter(chunk => chunk.end > start);
    const block: StereoBlock = [new Float32Array(end - start), new Float32Array(end - start)];
    for (const chunk of chunks) {
      const from = Math.max(start, chunk.start);
      const to = Math.min(end, chunk.end);
      if (to <= from) continue;
      block.forEach((channel, i) =>
        channel.set(chunk.channels[i].subarray(from - chunk.start, to - chunk.start), from - start)
      );
    }
    return block;
  };
}

/** Mixes down as a browser plays it: mono on both sides, 5.1 with the centre and surrounds folded in. */
function toStereo(sample: AudioSample): StereoBlock {
  const plane = (planeIndex: number) => {
    const data = new Float32Array(sample.numberOfFrames);
    sample.copyTo(data, { planeIndex, format: 'f32-planar' });
    return data;
  };
  const left = plane(0);
  if (sample.numberOfChannels === 1) return [left, left];
  const right = plane(1);
  if (sample.numberOfChannels === 6) {
    const [centre, surroundLeft, surroundRight] = [plane(2), plane(4), plane(5)];
    for (let i = 0; i < left.length; i++) {
      left[i] += Math.SQRT1_2 * (centre[i] + surroundLeft[i]);
      right[i] += Math.SQRT1_2 * (centre[i] + surroundRight[i]);
    }
  }
  return [left, right];
}
