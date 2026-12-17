import { memo, useContext, useEffect, useState } from 'react';
import Box from '@mui/joy/Box';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import { MERMAID_FAILURE_NOTE, SvgArtifact } from '../ArtifactCard';
import { ChevronIcon } from '../icons';
import { type MermaidFailure, type MermaidResult, renderMermaidDiagram } from '../mermaidDiagram';
import { CodeBlock, CodeBlockToolbar, revealToolbarSx } from './CodeBlock';
import { ReplyRenderOptionsContext } from './replyRenderOptions';

const LANGUAGE = 'mermaid';

/**
 * A ```mermaid fence in a reply, drawn as the diagram it describes.
 *
 * The picture goes through SvgArtifact's `<img>` path, never into this document as markup (see
 * SvgArtifact for why). While the round is still streaming the fence is half a diagram, so it
 * stays a code block until the reply settles. Re-drawn on a theme change, because mermaid bakes
 * its colors into the SVG.
 */
export const MermaidFence = memo(function MermaidFence({ code, mode }: { code: string; mode: 'light' | 'dark' }) {
  const { streaming } = useContext(ReplyRenderOptionsContext);
  const [result, setResult] = useState<MermaidResult | null>(null);
  const [imageFailed, setImageFailed] = useState(false);
  const [showSource, setShowSource] = useState(false);

  useEffect(() => {
    if (streaming) return;
    let cancelled = false;
    setResult(null);
    setImageFailed(false);
    void renderMermaidDiagram(code, mode).then(next => {
      if (!cancelled) setResult(next);
    });
    return () => {
      cancelled = true;
    };
  }, [code, mode, streaming]);

  if (streaming) return <CodeBlock code={code} language={LANGUAGE} mode={mode} />;

  if (result !== null && (!result.ok || imageFailed)) {
    // An image that will not load is a source mermaid accepted but produced an unusable SVG from.
    const reason: MermaidFailure = result.ok ? 'image' : result.reason;
    return (
      <Box data-testid="chat-markdown-mermaid-fallback">
        <CodeBlock code={code} language={LANGUAGE} mode={mode} />
        <Typography
          level="body-xs"
          textColor="text.tertiary"
          sx={{ mt: -0.75, mb: 1.5 }}
          data-testid="chat-markdown-mermaid-note"
          data-find-skip
        >
          {MERMAID_FAILURE_NOTE[reason]}
        </Typography>
      </Box>
    );
  }

  return (
    <Box
      sx={{
        position: 'relative',
        my: 1.5,
        borderRadius: 'sm',
        border: '1px solid',
        borderColor: 'divider',
        overflow: 'hidden',
        ...revealToolbarSx,
      }}
      data-testid={result?.ok ? 'chat-markdown-mermaid' : undefined}
    >
      {/* The frame and footer stay mounted from drawing to drawn, so an opened Source stays open. */}
      {result?.ok ? (
        <Box sx={{ bgcolor: 'background.level1' }}>
          <SvgArtifact
            content={result.svg}
            title="Diagram"
            maxHeight={640}
            testId="chat-markdown-mermaid-svg"
            onFailure={() => setImageFailed(true)}
          />
        </Box>
      ) : (
        <Box
          sx={{
            height: 96,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            bgcolor: 'background.level1',
          }}
          data-testid="chat-markdown-mermaid-drawing"
          data-find-skip
        >
          <Typography level="body-xs" textColor="text.tertiary">
            Drawing diagram...
          </Typography>
        </Box>
      )}
      {/* Before the footer in the DOM, so Tab reaches Copy code before Source. */}
      {result?.ok ? <CodeBlockToolbar code={code} language={LANGUAGE} /> : null}
      <Box
        component="details"
        open={showSource}
        onToggle={event => setShowSource(event.currentTarget.open)}
        data-testid="chat-markdown-mermaid-source"
      >
        <Stack
          component="summary"
          direction="row"
          spacing={0.75}
          alignItems="center"
          sx={{
            px: 1.5,
            py: 0.5,
            borderTop: '1px solid',
            borderColor: 'divider',
            cursor: 'pointer',
            listStyle: 'none',
            color: 'text.tertiary',
            '&::-webkit-details-marker': { display: 'none' },
            '&:hover': { color: 'text.secondary' },
          }}
          data-testid="chat-markdown-mermaid-source-summary"
        >
          <Typography level="body-xs" textColor="inherit" data-find-skip>
            Source
          </Typography>
          <Box sx={{ display: 'flex', opacity: 0.6 }}>
            <ChevronIcon open={showSource} />
          </Box>
        </Stack>
        <CodeBlock code={code} language={LANGUAGE} mode={mode} bare />
      </Box>
    </Box>
  );
});
