import { useEffect, useState } from 'react';
import Button from '@mui/joy/Button';
import Checkbox from '@mui/joy/Checkbox';
import FormControl from '@mui/joy/FormControl';
import FormHelperText from '@mui/joy/FormHelperText';
import FormLabel from '@mui/joy/FormLabel';
import Stack from '@mui/joy/Stack';
import Textarea from '@mui/joy/Textarea';
import Typography from '@mui/joy/Typography';
import {
  buildVoiceCaptionCues,
  replaceVoiceCaptions,
  voiceCaptionClips,
  type StudioAudioClip,
  type StudioTimeline,
  type VoiceCaptionTiming,
} from '@bike4mind/common';
import type { ProductionSpeechScript, ProductionsEditingApi } from '@shared/productions';
import { studioColor } from '../design/studioTokens';
import { mintTimelineId } from './timelineEdits';
import { call } from './useProductions';

type Outcome = { kind: 'done'; count: number; timing: VoiceCaptionTiming } | { kind: 'error'; message: string };

type ScriptState =
  | { status: 'loading' }
  | { status: 'ready'; script: ProductionSpeechScript | null }
  | { status: 'error' };

const TIMING_LABELS: Record<VoiceCaptionTiming, string> = {
  aligned: 'timed from the spoken words',
  estimated: 'spread over the clip (no word timing for this script)',
};

/**
 * "Generate captions from voiceover" for the selected voice clip: phrases of its script, timed from the speech
 * provider's word timing when it has one, laid under the clip on the captions track. Regenerating replaces the
 * captions synced to this clip; captions made by hand are never touched. The inspector keys this by clip id.
 */
export function VoiceCaptionsControl({
  api,
  timeline,
  voiceClip,
  sourceDurationMs,
  onChange,
}: {
  api: Pick<ProductionsEditingApi, 'speechScript'>;
  timeline: StudioTimeline;
  voiceClip: StudioAudioClip;
  sourceDurationMs?: number;
  onChange: (timeline: StudioTimeline) => void;
}) {
  const [script, setScript] = useState<ScriptState>({ status: 'loading' });
  const [text, setText] = useState('');
  const [sync, setSync] = useState(true);
  const [outcome, setOutcome] = useState<Outcome | null>(null);

  useEffect(() => {
    let live = true;
    void call(() => api.speechScript({ fileId: voiceClip.fileId })).then(result => {
      if (!live) return;
      if (!result.ok) return setScript({ status: 'error' });
      setScript({ status: 'ready', script: result.value });
      setText(current => current || (result.value?.text ?? ''));
    });
    return () => {
      live = false;
    };
  }, [api, voiceClip.fileId]);

  const loaded = script.status === 'ready' ? script.script : null;
  const hasSyncedCaptions = timeline.tracks.some(
    track => track.kind === 'captions' && track.clips.some(clip => clip.syncedVoiceClipId === voiceClip.id)
  );

  const generate = () => {
    const audioDurationMs = loaded?.durationMs ?? sourceDurationMs ?? voiceClip.trimStartMs + voiceClip.durationMs;
    const { cues, timing } = buildVoiceCaptionCues({ script: text, wordTimings: loaded?.wordTimings, audioDurationMs });
    const captions = voiceCaptionClips({
      voiceClip,
      cues,
      timelineDurationMs: timeline.durationMs,
      mintId: () => mintTimelineId('clip'),
      sync,
    });
    if (captions.length === 0) {
      setOutcome({ kind: 'error', message: 'Nothing to caption: add the words this clip says.' });
      return;
    }
    try {
      onChange(replaceVoiceCaptions(timeline, voiceClip.id, captions, () => mintTimelineId('track')));
      setOutcome({ kind: 'done', count: captions.length, timing });
    } catch (error) {
      setOutcome({ kind: 'error', message: error instanceof Error ? error.message : String(error) });
    }
  };

  return (
    <Stack spacing={1} data-testid="production-voice-captions">
      <FormControl size="sm">
        <FormLabel>Script</FormLabel>
        <Textarea
          size="sm"
          minRows={2}
          maxRows={6}
          value={text}
          placeholder={script.status === 'loading' ? 'Loading the script...' : 'The words this clip says'}
          slotProps={{ textarea: { 'aria-label': 'Script', 'data-testid': 'production-voice-captions-script-input' } }}
          onChange={event => setText(event.target.value)}
        />
        {script.status === 'error' && (
          <FormHelperText data-testid="production-voice-captions-load-error">
            Could not load the script for this clip. Type the words it says to caption it.
          </FormHelperText>
        )}
        {loaded?.truncated && (
          <FormHelperText>Only the start of a long script was kept. Paste the rest before generating.</FormHelperText>
        )}
      </FormControl>
      <Checkbox
        size="sm"
        label="Keep captions in sync with this clip"
        checked={sync}
        onChange={event => setSync(event.target.checked)}
        slotProps={{ input: { 'data-testid': 'production-voice-captions-sync-checkbox' } }}
      />
      <Button
        size="sm"
        variant="soft"
        disabled={script.status === 'loading' || text.trim().length === 0}
        data-testid="production-voice-captions-generate-btn"
        onClick={generate}
      >
        {hasSyncedCaptions ? 'Regenerate captions from voiceover' : 'Generate captions from voiceover'}
      </Button>
      {outcome?.kind === 'done' && (
        <Typography level="body-xs" data-testid="production-voice-captions-result">
          {outcome.count} captions, {TIMING_LABELS[outcome.timing]}.
        </Typography>
      )}
      {outcome?.kind === 'error' && (
        <Typography level="body-xs" sx={{ color: studioColor('danger') }} data-testid="production-voice-captions-error">
          {outcome.message}
        </Typography>
      )}
    </Stack>
  );
}
