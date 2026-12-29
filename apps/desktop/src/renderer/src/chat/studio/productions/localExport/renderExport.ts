import {
  AudioSample,
  AudioSampleSource,
  canEncodeAudio,
  canEncodeVideo,
  CanvasSource,
  Mp4OutputFormat,
  Output,
  Quality,
  StreamTarget,
  type StreamTargetChunk,
} from 'mediabunny';
import type { ProductionExportBridge } from '@shared/productionExport';
import { backdropSize, paintBackdrop } from '../clipFraming';
import { clipFadeGain } from '../timelinePlayback';
import { captionPicture } from './captionPicture';
import { buildExportPlan, clipPlacement, encodedSize, isShownAt, type PlacedClip } from './exportPlan';
import { EXPORT_SAMPLE_RATE, mixAudioBlock, type MixInput } from './mixAudio';
import { ExportError, openPicture, openSound, type PictureReader, type SoundReader } from './sources';

const BITS_PER_PIXEL = 0.12;
const AUDIO_BITRATE = 192_000;
const WRITE_CHUNK_BYTES = 4 * 1024 * 1024;
// The most audio packets a second any encoder here makes, to reserve room for the file's index.
const MAX_AUDIO_PACKETS_PER_SECOND = 100;
const PROGRESS_EVERY_FRAMES = 10;

/**
 * Renders one output of a production to MP4 in this window, streaming sources in and the file out through `bridge`.
 * Reads the timeline through the same helpers as the preview and frames it like the server export.
 */
export async function renderExport(bridge: ProductionExportBridge): Promise<void> {
  const { timeline, output, sources } = await bridge.job();
  const { fps } = timeline;
  const plan = buildExportPlan(timeline);
  const size = encodedSize(output);
  const totalSec = plan.totalFrames / fps;
  const totalSamples = Math.round(totalSec * EXPORT_SAMPLE_RATE);

  const videoQuality = new Quality({ bitrate: Math.round(size.width * size.height * fps * BITS_PER_PIXEL) });
  if (!(await canEncodeVideo('avc', { ...size, frameRate: fps, quality: videoQuality }))) {
    throw new ExportError(`This computer cannot make a ${size.width}x${size.height} MP4 video.`);
  }
  const audioQuality = new Quality({ bitrate: AUDIO_BITRATE });
  // Chromium has no AAC encoder on Linux; MP4 carries Opus there.
  const audioOptions = { numberOfChannels: 2, sampleRate: EXPORT_SAMPLE_RATE, quality: audioQuality };
  const audioCodec = (await canEncodeAudio('aac', audioOptions)) ? 'aac' : 'opus';
  if (audioCodec === 'opus' && !(await canEncodeAudio(audioCodec, audioOptions))) {
    throw new ExportError('This computer cannot encode the sound for an MP4 video.');
  }

  const canvas = new OffscreenCanvas(size.width, size.height);
  const context = canvas.getContext('2d', { alpha: false });
  if (!context) throw new Error('No canvas to draw the export on');
  context.imageSmoothingQuality = 'high';
  const backdropArea = backdropSize(output);
  const backdropCanvas = new OffscreenCanvas(backdropArea.width, backdropArea.height);
  const backdropContext = backdropCanvas.getContext('2d');
  if (!backdropContext) throw new Error('No canvas to draw the backdrop on');

  const file = new Output({
    format: new Mp4OutputFormat({ fastStart: 'reserve' }),
    target: new StreamTarget(
      new WritableStream<StreamTargetChunk>({ write: ({ position, data }) => bridge.write(position, data) }),
      { chunked: true, chunkSize: WRITE_CHUNK_BYTES }
    ),
  });
  const videoOut = new CanvasSource(canvas, { codec: 'avc', quality: videoQuality });
  const audioOut = new AudioSampleSource({ codec: audioCodec, quality: audioQuality });
  file.addVideoTrack(videoOut, { frameRate: fps, maximumPacketCount: plan.totalFrames });
  file.addAudioTrack(audioOut, { maximumPacketCount: Math.ceil((totalSec + 1) * MAX_AUDIO_PACKETS_PER_SECOND) });

  const pictures = new Map<PlacedClip<unknown>, PictureReader>();
  const captions = new Map<PlacedClip<unknown>, ImageBitmap>();
  const sounds = new Map<PlacedClip<unknown>, SoundReader | null>();
  const sourceOf = (fileId: string) => {
    const source = sources[fileId];
    if (!source) throw new Error(`No source for ${fileId}`);
    return source;
  };

  const drawFrame = async (frame: number) => {
    context.globalAlpha = 1;
    context.fillStyle = timeline.backgroundColor;
    context.fillRect(0, 0, size.width, size.height);
    for (const placed of plan.video) {
      let picture = pictures.get(placed);
      if (!isShownAt(placed, frame)) {
        if (picture) {
          picture.close();
          pictures.delete(placed);
        }
        continue;
      }
      const { clip, window } = placed;
      if (!picture) {
        picture = await openPicture(bridge, clip.fileId, sourceOf(clip.fileId), {
          trimStartSec: clip.trimStartMs / 1000,
          frames: window.endFrame - window.startFrame,
          fps,
        });
        pictures.set(placed, picture);
      }
      context.globalAlpha = clipFadeGain(clip, (frame * 1000) / fps);
      const { backdrop, ...placement } = clipPlacement(clip, output.aspectRatio, picture.size, size);
      const source = picture.size;
      await picture.drawNext(draw => {
        if (backdrop) {
          paintBackdrop(backdropContext, draw, source);
          const { x, y, width, height } = placement.to;
          context.save();
          // Only around the picture: under it, a fading clip would show the backdrop through.
          context.beginPath();
          context.rect(0, 0, size.width, size.height);
          context.rect(x, y, width, height);
          context.clip('evenodd');
          context.drawImage(backdropCanvas, 0, 0, size.width, size.height);
          context.restore();
        }
        draw(context, placement);
      });
    }
    context.globalAlpha = 1;
    for (const placed of plan.captions) {
      let picture = captions.get(placed);
      if (!isShownAt(placed, frame)) {
        picture?.close();
        captions.delete(placed);
        continue;
      }
      if (!picture) {
        picture = await captionPicture(placed.clip, size);
        captions.set(placed, picture);
      }
      context.drawImage(picture, 0, 0);
    }
  };

  const addSound = async (startSample: number) => {
    const length = Math.min(EXPORT_SAMPLE_RATE, totalSamples - startSample);
    if (length <= 0) return;
    const [startSec, endSec] = [startSample / EXPORT_SAMPLE_RATE, (startSample + length) / EXPORT_SAMPLE_RATE];
    const inputs: MixInput[] = [];
    for (const placed of plan.audio) {
      const { clip, window } = placed;
      let reader = sounds.get(placed);
      if (window.startSec >= endSec || window.startSec + window.durationSec <= startSec) {
        reader?.close();
        sounds.delete(placed);
        continue;
      }
      if (reader === undefined) {
        reader = await openSound(bridge, clip.fileId, sourceOf(clip.fileId), clip.trimStartMs / 1000);
        sounds.set(placed, reader);
      }
      if (reader) inputs.push({ ...placed, reader });
    }
    const [left, right] = await mixAudioBlock(inputs, startSample, length);
    const data = new Float32Array(length * 2);
    data.set(left);
    data.set(right, length);
    const sample = new AudioSample({
      data,
      format: 'f32-planar',
      numberOfChannels: 2,
      sampleRate: EXPORT_SAMPLE_RATE,
      timestamp: startSec,
    });
    try {
      await audioOut.add(sample);
    } finally {
      sample.close();
    }
  };

  try {
    await file.start();
    for (let frame = 0; frame < plan.totalFrames; frame++) {
      if (frame % fps === 0) await addSound((frame / fps) * EXPORT_SAMPLE_RATE);
      await drawFrame(frame);
      await videoOut.add(frame / fps, 1 / fps);
      if (frame % PROGRESS_EVERY_FRAMES === 0) await bridge.progress(frame / plan.totalFrames);
    }
    await file.finalize();
  } catch (error) {
    await file.cancel().catch(() => {});
    throw error;
  } finally {
    for (const picture of pictures.values()) picture.close();
    for (const picture of captions.values()) picture.close();
    for (const sound of sounds.values()) sound?.close();
  }
}
