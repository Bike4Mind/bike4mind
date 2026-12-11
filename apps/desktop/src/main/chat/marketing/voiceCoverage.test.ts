import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { assertVoiceCoversVideo, checkVoiceCoverage, readCompositionTiming } from './voiceCoverage';

function composition({
  video = '14',
  voice = '<audio id="voice" data-start="0" data-duration="12.3" src="voice/main.mp3"></audio>',
  extra = '',
}: { video?: string; voice?: string; extra?: string } = {}): string {
  return `<!doctype html>
<!-- Add <audio id="voice" data-start="0" data-duration="20" src="voice/x.mp3"></audio> here. -->
<html><body>
<div id="root" data-composition-id="main" data-start="0" data-duration="${video}" data-width="1080" data-height="1920">
  ${voice}
  ${extra}
</div>
<script>const html = '<audio id="voice" data-start="5" src="voice/fake.mp3">';</script>
</body></html>`;
}

const MUSIC =
  '<audio id="music" data-start="0" data-duration="20" data-track-index="3" src="music/bed.mp3" ' +
  `data-automation='{"version":1,"lanes":[{"target":"volume","points":[{"t":0,"v":0},{"t":1,"v":0.12}]}]}'></audio>`;

describe('readCompositionTiming', () => {
  it('reads the root length and the voice element, ignoring comments and scripts', () => {
    expect(readCompositionTiming(composition())).toEqual({
      videoSeconds: 14,
      voice: { src: 'voice/main.mp3', startSeconds: 0, declaredSeconds: 12.3 },
    });
  });

  it('reports no voice when only the comment and the script spell one', () => {
    expect(readCompositionTiming(composition({ voice: '' }))).toEqual({ videoSeconds: 14 });
  });

  it('refuses a root without a numeric data-duration', () => {
    expect(() => readCompositionTiming(composition({ video: 'twenty' }))).toThrow(/not a number of seconds/);
    expect(() => readCompositionTiming('<div data-composition-id="main"></div>')).toThrow(/needs data-duration/);
    expect(() => readCompositionTiming('<div></div>')).toThrow(/no root element/);
  });
});

describe('assertVoiceCoversVideo', () => {
  const timing = (videoSeconds: number, startSeconds = 0, declaredSeconds?: number) => ({
    videoSeconds,
    voice: { src: 'voice/main.mp3', startSeconds, ...(declaredSeconds === undefined ? {} : { declaredSeconds }) },
  });

  it('accepts a cut that ends within 1.5 s of the narration', () => {
    expect(() => assertVoiceCoversVideo(timing(18.5, 0, 17), 17)).not.toThrow();
    expect(() => assertVoiceCoversVideo(timing(17, 0.5), 16.5)).not.toThrow();
  });

  it('refuses the long trailing silence of a fixed 20 s cut over a 12.3 s narration', () => {
    const run = () => assertVoiceCoversVideo(timing(20, 0, 20), 12.3);
    expect(run).toThrow(/ends at 12\.3 s but the video runs to 20\.0 s, leaving 7\.7 s without narration/);
    // A cut sized to it would be under 15 s, so the advice is to re-voice a longer script.
    expect(run).toThrow(/script is too short.*call marketing_voice again/);
  });

  it('suggests a cut length when the narration is long enough', () => {
    expect(() => assertVoiceCoversVideo(timing(25, 0), 18)).toThrow(/Set the root data-duration to about 19\.0 s/);
  });

  it('refuses a narration that starts later than 1 s', () => {
    expect(() => assertVoiceCoversVideo(timing(20, 2), 17.5)).toThrow(/starts at 2\.0 s.*data-start/);
  });

  it('refuses a voice data-duration that cuts the narration off', () => {
    expect(() => assertVoiceCoversVideo(timing(20, 0, 15), 19)).toThrow(/would be cut off.*19\.00/);
  });

  it('refuses a narration that runs past the end of the video', () => {
    expect(() => assertVoiceCoversVideo(timing(18, 0), 19)).toThrow(/last words would be cut/);
  });

  it('refuses a composition with no narration', () => {
    expect(() => assertVoiceCoversVideo({ videoSeconds: 20 }, 0)).toThrow(/has no narration/);
  });
});

describe('checkVoiceCoverage', () => {
  async function folder(html: string, withVoice = true): Promise<string> {
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'voice-coverage-')));
    await writeFile(join(dir, 'index.html'), html);
    if (withVoice) {
      await mkdir(join(dir, 'voice'), { recursive: true });
      await writeFile(join(dir, 'voice', 'main.mp3'), 'mp3');
    }
    return dir;
  }
  const signal = new AbortController().signal;

  it('measures the voice file named by the composition', async () => {
    const dir = await folder(composition({ video: '13.5' }));
    const measure = vi.fn(async () => 12_300);
    await checkVoiceCoverage(dir, measure, signal);
    expect(measure).toHaveBeenCalledWith(join(dir, 'voice', 'main.mp3'), signal);
  });

  it('refuses from the measured length, not the declared one', async () => {
    const dir = await folder(
      composition({ video: '20', voice: '<audio id="voice" data-start="0" data-duration="20" src="voice/main.mp3">' })
    );
    await expect(checkVoiceCoverage(dir, async () => 12_300, signal)).rejects.toThrow(/7\.7 s without narration/);
  });

  it('ignores the music bed: a bed that fills the cut does not hide a short narration', async () => {
    const dir = await folder(composition({ video: '20', extra: MUSIC }));
    await expect(checkVoiceCoverage(dir, async () => 12_300, signal)).rejects.toThrow(/without narration/);
    const fits = await folder(composition({ video: '13.5', extra: MUSIC }));
    await expect(checkVoiceCoverage(fits, async () => 12_300, signal)).resolves.toBeUndefined();
  });

  it('refuses a voice file outside the composition or missing', async () => {
    const escaped = await folder(composition({ voice: '<audio id="voice" src="../voice/main.mp3"></audio>' }));
    await expect(checkVoiceCoverage(escaped, async () => 12_300, signal)).rejects.toThrow(/not in the composition/);
    const missing = await folder(composition(), false);
    await expect(checkVoiceCoverage(missing, async () => 12_300, signal)).rejects.toThrow(/not in the composition/);
  });
});
