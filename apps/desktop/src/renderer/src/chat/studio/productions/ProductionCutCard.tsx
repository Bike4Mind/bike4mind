import { useEffect, useMemo, useRef, useState } from 'react';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import CircularProgress from '@mui/joy/CircularProgress';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import { studioTimelineFileIds, type StudioTimeline } from '@bike4mind/common';
import type { ChatToolCall } from '@shared/chat';
import type { ProductionDetail, ProductionsEditingApi } from '@shared/productions';
import { ClapperIcon } from '../../icons';
import { studioColor, studioPanelSx } from '../design/studioTokens';
import { AspectButton, aspectTestId } from './outputAspects';
import { ExportPanel, type ExportApi } from './ProductionExport';
import { PlaybackTransport } from './ProductionWorkspace';
import TimelinePreview from './TimelinePreview';
import { usePlaybackClock } from './usePlaybackClock';
import { useProductionAssets, useProductionEditorState, useTimelineFiles } from './useProductionEditing';

export const PRODUCTION_ASSEMBLE_TOOL_NAME = 'production_assemble';
const PRODUCTION_ID = /^[a-f0-9]{24}$/i;

export type CutApi = ExportApi & Pick<ProductionsEditingApi, 'editor' | 'asset' | 'onChanged'>;

/** The production a finished, successful production_assemble call laid out, or null. */
export function assembledProductionId(call: Pick<ChatToolCall, 'name' | 'status' | 'input' | 'preview'>) {
  if (call.name !== PRODUCTION_ASSEMBLE_TOOL_NAME || call.status !== 'done') return null;
  if (call.preview?.startsWith('Error')) return null;
  const id = call.input.compositionId;
  return typeof id === 'string' && PRODUCTION_ID.test(id) ? id.toLowerCase() : null;
}

const exportDetail = (
  id: string,
  timeline: StudioTimeline
): Pick<ProductionDetail, 'id' | 'outputs' | 'videoTracks'> => ({
  id,
  outputs: timeline.outputs,
  videoTracks: timeline.tracks.flatMap(track =>
    track.kind === 'video'
      ? [
          {
            id: track.id,
            enabled: track.enabled,
            clips: track.clips.map(clip => ({
              id: clip.id,
              label: '',
              startMs: clip.startMs,
              durationMs: clip.durationMs,
            })),
          },
        ]
      : []
  ),
});

function CutPlayer({ api, timeline, syncs }: { api: CutApi; timeline: StudioTimeline; syncs: number }) {
  const fileIds = useMemo(() => studioTimelineFileIds(timeline), [timeline]);
  const assets = useProductionAssets(api, fileIds, syncs);
  const { files, reportDuration } = useTimelineFiles(timeline, assets);
  const clock = usePlaybackClock(timeline.durationMs);
  const [outputId, setOutputId] = useState(timeline.outputs[0]?.id);
  const output = timeline.outputs.find(candidate => candidate.id === outputId) ?? timeline.outputs[0];
  if (!output) {
    return (
      <Typography level="body-sm" sx={{ color: studioColor('text-muted') }}>
        This cut has no output size to preview.
      </Typography>
    );
  }
  return (
    <Stack spacing={1}>
      <Box sx={{ '& [data-testid="production-preview"]': { height: 'min(40vh, 320px)', minHeight: 180 } }}>
        <TimelinePreview
          timeline={timeline}
          output={output}
          files={files}
          clock={clock}
          onSourceDuration={reportDuration}
        />
      </Box>
      <Stack direction="row" spacing={1.5} alignItems="center" flexWrap="wrap" useFlexGap>
        <PlaybackTransport clock={clock} durationMs={timeline.durationMs} />
        {timeline.outputs.length > 1 && (
          <Stack
            direction="row"
            spacing={0.5}
            flexWrap="wrap"
            useFlexGap
            role="group"
            aria-label="Preview size"
            sx={{ minWidth: 0 }}
          >
            {timeline.outputs.map(candidate => (
              <AspectButton
                key={candidate.id}
                ratio={candidate.aspectRatio}
                selected={candidate.id === output.id}
                onClick={() => setOutputId(candidate.id)}
                testId={`production-preview-size-${aspectTestId(candidate.aspectRatio)}`}
              />
            ))}
          </Stack>
        )}
      </Stack>
    </Stack>
  );
}

function CutBody({ api, id }: { api: CutApi; id: string }) {
  const editor = useProductionEditorState(api, id);
  const { sync } = editor;
  useEffect(
    () =>
      api.onChanged?.(event => {
        if (event.id === id) void sync();
      }),
    [api, id, sync]
  );
  if (editor.error) {
    return (
      <Stack direction="row" spacing={1} alignItems="center">
        <Typography level="body-sm" sx={{ color: studioColor('danger') }}>
          {editor.error.message}
        </Typography>
        <Button size="sm" variant="plain" color="neutral" onClick={editor.retry} data-testid="production-cut-retry-btn">
          Retry
        </Button>
      </Stack>
    );
  }
  if (!editor.state) return <CircularProgress size="sm" />;
  const { timeline } = editor.state;
  return (
    <Stack spacing={1.5}>
      <CutPlayer key={editor.version} api={api} timeline={timeline} syncs={editor.syncs} />
      <ExportPanel api={api} detail={exportDetail(id, timeline)} disabled={false} label="Export the cut" />
    </Stack>
  );
}

/**
 * The finished cut under a production_assemble result: the timeline preview player, then the editor's Export flow.
 * Mounted once scrolled near, so a long history of cuts does not load every clip at once.
 */
export function ProductionCutCard({
  call,
  api = window.b4m.productions,
}: {
  call: Pick<ChatToolCall, 'name' | 'status' | 'input' | 'preview'>;
  api?: CutApi;
}) {
  const id = assembledProductionId(call);
  const ref = useRef<HTMLDivElement>(null);
  const [seen, setSeen] = useState(() => typeof IntersectionObserver === 'undefined');
  useEffect(() => {
    const element = ref.current;
    if (seen || !element) return;
    const observer = new IntersectionObserver(
      entries => {
        if (entries.some(entry => entry.isIntersecting)) {
          setSeen(true);
          observer.disconnect();
        }
      },
      { rootMargin: '200px' }
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [seen, id]);
  if (!id) return null;
  return (
    <Stack ref={ref} spacing={1} sx={{ ...studioPanelSx, p: 1.5, my: 1 }} data-testid="production-cut-card">
      <Stack direction="row" spacing={1} alignItems="center">
        <Box component="span" sx={{ display: 'inline-flex', color: studioColor('accent') }}>
          <ClapperIcon />
        </Box>
        <Typography level="title-sm" sx={{ color: studioColor('text-strong') }}>
          The cut
        </Typography>
      </Stack>
      {seen ? <CutBody api={api} id={id} /> : <Box sx={{ minHeight: 200 }} />}
    </Stack>
  );
}
