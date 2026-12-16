import { useCallback, useEffect, useState } from 'react';
import Box from '@mui/joy/Box';
import Skeleton from '@mui/joy/Skeleton';
import Typography from '@mui/joy/Typography';
import { useTheme } from '@mui/joy/styles';
import type { ArtifactCompileFailure, ArtifactCompileRequest, ArtifactCompileResult } from '@shared/artifactCompile';
import { CHART_PALETTES } from '../theme';
import { FRAME_HEIGHT, HtmlArtifactFrame } from './HtmlArtifactFrame';

type CompiledType = ArtifactCompileRequest['type'];

const CHART_HEIGHT = 360;
/** A cached compile answers well inside this, so reopening a chat never flashes the placeholder. */
const PREPARING_DELAY_MS = 100;
const MAX_ERROR_LENGTH = 200;

export function isCompiledType(type: string): type is CompiledType {
  return type === 'react' || type === 'recharts';
}

/** What the card says when there is nothing to draw. The module list is the bundler's allowlist. */
export function compileFailureNote({ kind, message, module }: Omit<ArtifactCompileFailure, 'ok'>): string {
  switch (kind) {
    case 'import':
      return `This component imports "${module ?? ''}", which is not available here. Available: react, recharts, lucide-react, d3, lodash, mathjs, papaparse, xlsx.`;
    case 'chart':
      return `This chart could not be drawn: ${message}`;
    case 'timeout':
      return 'This component took too long to prepare.';
    case 'compile':
      return `This component could not be compiled: ${message}`;
  }
}

/** The message comes from the frame, so from model code: it is only ever shown as text, and cut short. */
function runtimeFailureNote(type: CompiledType, message: string): string {
  const shown = message.slice(0, MAX_ERROR_LENGTH);
  return type === 'recharts'
    ? `This chart could not be drawn: ${shown}`
    : `This component stopped with an error: ${shown}`;
}

/**
 * A React or recharts artifact, compiled in main and run in the same isolated frame as an HTML one.
 *
 * Draws nothing once it has failed and reports why through `onFailure`, which is called with
 * undefined whenever a new attempt starts. It stays mounted through a failure so that changed
 * content gets that new attempt.
 */
export function CompiledArtifactFrame({
  type,
  content,
  title,
  fill,
  onFailure,
}: {
  type: CompiledType;
  content: string;
  title: string;
  fill: boolean;
  onFailure: (note: string | undefined) => void;
}) {
  const palette = CHART_PALETTES[useTheme().palette.mode === 'dark' ? 'dark' : 'light'];
  const [html, setHtml] = useState<string | null>(null);
  const [status, setStatus] = useState<'waiting' | 'preparing' | 'ready' | 'failed'>('waiting');

  useEffect(() => {
    let cancelled = false;
    setStatus('waiting');
    setHtml(null);
    onFailure(undefined);
    const preparing = setTimeout(() => setStatus('preparing'), PREPARING_DELAY_MS);

    const settle = (result: ArtifactCompileResult) => {
      if (cancelled) return;
      clearTimeout(preparing);
      if (result.ok) {
        setHtml(result.html);
        setStatus('ready');
      } else {
        setStatus('failed');
        onFailure(compileFailureNote(result));
      }
    };
    window.b4m.artifacts
      .compile({ type, content })
      .then(settle, (error: unknown) =>
        settle({ ok: false, kind: 'compile', message: error instanceof Error ? error.message : String(error) })
      );

    return () => {
      cancelled = true;
      clearTimeout(preparing);
    };
  }, [type, content, onFailure]);

  const onRuntimeError = useCallback(
    (message: string) => {
      setStatus('failed');
      onFailure(runtimeFailureNote(type, message));
    },
    [type, onFailure]
  );

  const height = fill ? '100%' : type === 'recharts' ? CHART_HEIGHT : FRAME_HEIGHT;

  if (status === 'failed') return null;
  if (status !== 'ready' || html === null) return <Box sx={{ height }}>{status === 'preparing' && <Preparing />}</Box>;

  return (
    <HtmlArtifactFrame
      content={html}
      title={title}
      height={height}
      onRuntimeError={onRuntimeError}
      {...(type === 'recharts' ? { palette } : {})}
    />
  );
}

function Preparing() {
  return (
    <Box
      role="status"
      sx={{ height: '100%', display: 'grid', placeItems: 'center' }}
      data-testid="chat-artifact-preparing"
    >
      <Box sx={{ width: '46%', textAlign: 'center' }}>
        <Skeleton animation={false} variant="rectangular" sx={{ height: 10, borderRadius: 'xs', my: 0.75 }} />
        <Skeleton
          animation={false}
          variant="rectangular"
          sx={{ height: 10, width: '65%', borderRadius: 'xs', my: 0.75, mx: 'auto' }}
        />
        <Typography level="body-sm" textColor="text.tertiary" sx={{ mt: 1.25 }}>
          Preparing preview...
        </Typography>
      </Box>
    </Box>
  );
}
