export type PcmAudio = {
  sampleRate: number;
  channels: number;
  /** Interleaved signed 16-bit samples. */
  samples: Int16Array;
};

export function frameCount(audio: PcmAudio): number {
  return Math.floor(audio.samples.length / audio.channels);
}

export function durationOf(audio: PcmAudio): number {
  return frameCount(audio) / audio.sampleRate;
}

export function decodeWav(bytes: Uint8Array): PcmAudio {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (offset: number) => String.fromCharCode(...bytes.subarray(offset, offset + 4));
  if (bytes.length < 12 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw new Error('Not a WAV file');

  let format: { channels: number; sampleRate: number; bits: number; code: number } | undefined;
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const id = tag(offset);
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (id === 'fmt ') {
      format = {
        code: view.getUint16(body, true),
        channels: view.getUint16(body + 2, true),
        sampleRate: view.getUint32(body + 4, true),
        bits: view.getUint16(body + 14, true),
      };
    } else if (id === 'data') {
      if (!format) throw new Error('WAV data before fmt chunk');
      if (format.code === 0xfffe)
        throw new Error('This WAV uses the extensible format, which is not supported; re-export it as 16-bit PCM');
      if (format.code !== 1) throw new Error('Only uncompressed 16-bit PCM WAV is supported');
      if (format.bits !== 16) throw new Error(`${format.bits}-bit WAV is not supported; re-export it as 16-bit PCM`);
      if (format.channels < 1 || format.sampleRate < 1) throw new Error('Invalid WAV format');
      const length = Math.min(size, bytes.length - body);
      const count = Math.floor(length / 2 / format.channels) * format.channels;
      const samples = new Int16Array(count);
      for (let i = 0; i < count; i++) samples[i] = view.getInt16(body + i * 2, true);
      return { sampleRate: format.sampleRate, channels: format.channels, samples };
    }
    offset = body + size + (size % 2);
  }
  throw new Error('WAV has no data chunk');
}

export function encodeWav(audio: PcmAudio): Uint8Array {
  const dataBytes = audio.samples.length * 2;
  const out = new Uint8Array(44 + dataBytes);
  const view = new DataView(out.buffer);
  const write = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) out[offset + i] = text.charCodeAt(i);
  };
  write(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  write(8, 'WAVE');
  write(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, audio.channels, true);
  view.setUint32(24, audio.sampleRate, true);
  view.setUint32(28, audio.sampleRate * audio.channels * 2, true);
  view.setUint16(32, audio.channels * 2, true);
  view.setUint16(34, 16, true);
  write(36, 'data');
  view.setUint32(40, dataBytes, true);
  for (let i = 0; i < audio.samples.length; i++) view.setInt16(44 + i * 2, audio.samples[i], true);
  return out;
}

const amplitude = (db: number): number => 10 ** (db / 20) * 32768;

/** Scales `audio` to `rmsDb` (dBFS), or less where that would push its peak over `peakDb`. Returns a new buffer. */
export function levelTo(audio: PcmAudio, rmsDb: number, peakDb: number): PcmAudio {
  let peak = 0;
  let sum = 0;
  for (const sample of audio.samples) {
    peak = Math.max(peak, Math.abs(sample));
    sum += sample * sample;
  }
  if (peak === 0) return audio;
  const gain = Math.min(amplitude(rmsDb) / Math.sqrt(sum / audio.samples.length), amplitude(peakDb) / peak);
  return { ...audio, samples: audio.samples.map(sample => Math.round(sample * gain)) };
}

/**
 * Cut `audio` to exactly `seconds`, looping it when it is shorter and `loop` is set, then fade the
 * last `fadeOutSeconds` to silence. Returns a new buffer; the input is not modified.
 */
export function trimWithFadeOut(
  audio: PcmAudio,
  seconds: number,
  options: { fadeOutSeconds: number; loop: boolean; loopCrossfadeSeconds?: number }
): PcmAudio {
  const sourceFrames = frameCount(audio);
  if (sourceFrames === 0) throw new Error('Audio is empty');
  const wanted = Math.max(1, Math.round(seconds * audio.sampleRate));
  const frames = options.loop ? wanted : Math.min(wanted, sourceFrames);
  const { channels } = audio;
  const samples = new Int16Array(frames * channels);
  const crossfade = options.loop ? Math.round((options.loopCrossfadeSeconds ?? 0) * audio.sampleRate) : 0;
  // Each pass starts `crossfade` frames early, blending the previous pass's tail into the new head.
  const period = crossfade > 0 && sourceFrames > crossfade * 2 ? sourceFrames - crossfade : sourceFrames;
  const blend = period < sourceFrames ? crossfade : 0;
  for (let frame = 0; frame < frames; frame++) {
    const position = frame % period;
    const from = position * channels;
    const seam = blend > 0 && frame >= period && position < blend;
    const mix = seam ? position / blend : 1;
    const tail = (period + position) * channels;
    for (let channel = 0; channel < channels; channel++) {
      const head = audio.samples[from + channel];
      samples[frame * channels + channel] = seam
        ? Math.round(head * mix + audio.samples[tail + channel] * (1 - mix))
        : head;
    }
  }

  const fadeFrames = Math.min(frames, Math.round(options.fadeOutSeconds * audio.sampleRate));
  for (let i = 0; i < fadeFrames; i++) {
    const gain = 1 - (i + 1) / fadeFrames;
    const frame = frames - fadeFrames + i;
    for (let channel = 0; channel < channels; channel++) {
      const index = frame * channels + channel;
      samples[index] = Math.round(samples[index] * gain);
    }
  }
  return { sampleRate: audio.sampleRate, channels, samples };
}
