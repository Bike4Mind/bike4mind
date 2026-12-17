import { useEffect, useRef, useState } from 'react';
import Box from '@mui/joy/Box';
import Typography from '@mui/joy/Typography';
import type { ChartPalette } from '@shared/artifactCompile';

/** Must match ARTIFACT_SANDBOX_URL in main/chat/artifacts/sandboxProtocol.ts. */
const SANDBOX_URL = 'b4m-artifact://sandbox/';

/**
 * Everything the frame is allowed to do. `allow-scripts` alone, and the omissions are the point.
 *
 * Without `allow-same-origin` the document runs on an OPAQUE origin: it is cross-origin to this
 * renderer whatever it was served from, so it cannot touch `window.parent`'s document, read
 * anything off it, or reach `window.b4m` - the preload bridge is exposed on the renderer's own
 * window, which the frame has no access to. Adding `allow-same-origin` here would hand every
 * artifact the full bridge, and with it this app's filesystem and shell tools.
 *
 * `allow-popups`, `allow-modals`, `allow-top-navigation` and `allow-forms` are left out for the
 * smaller reasons: an artifact should not be able to open a window, block the app behind an
 * alert(), navigate the app out from under the user, or submit anywhere.
 */
const FRAME_SANDBOX = 'allow-scripts';

/** A frame's height in the transcript. */
export const FRAME_HEIGHT = 420;

/**
 * Render one HTML document in isolation: an HTML artifact, or what main compiled a React or chart
 * artifact into (CompiledArtifactFrame).
 *
 * The frame loads this app's own `b4m-artifact:` scheme rather than being given the artifact in
 * a `srcdoc`: a srcdoc document inherits the embedding page's CSP, which here is
 * `script-src 'self'` and would stop the artifact's own inline scripts dead. A real navigation
 * to a served document gets that document's own policy instead, and main sets one that allows
 * inline script and style and nothing remote at all (see sandboxProtocol.ts).
 *
 * Content crosses by postMessage after the frame says it is ready, exactly as the web app's
 * HtmlArtifactViewer does: the frame cannot be handed the markup before it has a listener, and
 * an opaque origin cannot be named as a targetOrigin, hence '*'. One thing is read
 * back, and only where `onRuntimeError` is given: the message of an error that stopped a compiled
 * artifact. Any artifact script could send it, so it is treated as text and nothing more.
 */
export function HtmlArtifactFrame({
  content,
  title,
  height = FRAME_HEIGHT,
  preview = false,
  palette,
  onRuntimeError,
}: {
  content: string;
  title: string;
  height?: number | string;
  /** A thumbnail: drawn but never focused, clicked or announced; the card around it is the control. */
  preview?: boolean;
  /** A chart's colors, sent with its document and again whenever they change. */
  palette?: ChartPalette;
  onRuntimeError?: (message: string) => void;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const sent = useRef(false);
  // Read when the document is sent, which can be after a theme change the ready handler never saw.
  const currentPalette = useRef(palette);
  currentPalette.current = palette;
  const [failed, setFailed] = useState(false);

  const send = () => {
    // The frame swaps its whole document in, which fires `load` a SECOND time; without this the
    // artifact would be posted again into a document that no longer has the listener.
    if (sent.current) return;
    sent.current = true;
    frame.current?.contentWindow?.postMessage(
      { type: 'artifact-html', content, ...(currentPalette.current ? { palette: currentPalette.current } : {}) },
      '*'
    );
  };

  useEffect(() => {
    sent.current = false;
    setFailed(false);

    const onMessage = (event: MessageEvent) => {
      // Provenance is the window reference, not the origin: an opaque origin reports 'null',
      // which is not something to check against. No other window holds a handle to this frame.
      if (event.source !== frame.current?.contentWindow) return;
      if ((event.data as { type?: string } | null)?.type !== 'artifact-sandbox-ready') return;
      send();
    };

    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
    // `send` is rebuilt every render around the current `content`, so the handler registered
    // here always posts the same body the effect was re-run for.
  }, [content]);

  useEffect(() => {
    // Before the document is sent there is nobody to restyle: it goes out with the current palette.
    if (!palette || !sent.current) return;
    frame.current?.contentWindow?.postMessage({ type: 'artifact-theme', palette }, '*');
  }, [palette]);

  useEffect(() => {
    if (!onRuntimeError) return;
    const onMessage = (event: MessageEvent) => {
      if (event.source !== frame.current?.contentWindow) return;
      const data = event.data as { type?: unknown; message?: unknown } | null;
      if (data?.type === 'artifact-error' && typeof data.message === 'string') onRuntimeError(data.message);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [onRuntimeError]);

  if (failed) {
    return (
      <Typography level="body-xs" textColor="text.tertiary" sx={{ p: 1.5 }} data-testid="chat-artifact-frame-error">
        This artifact could not be displayed. Its source is below.
      </Typography>
    );
  }

  return (
    <Box
      component="iframe"
      ref={frame}
      src={SANDBOX_URL}
      sandbox={FRAME_SANDBOX}
      title={title}
      // `load` is the reliable trigger, and the ready message above is the backstop rather than
      // the other way round. The frame announces itself from an inline script that runs while
      // this component is still committing, so a listener attached in the effect can miss it
      // outright - which is what left a mounted frame blank. `load` fires after that script has
      // run, so the frame's own listener is certainly up by the time this posts.
      onLoad={send}
      onError={() => setFailed(true)}
      {...(preview ? { tabIndex: -1, 'aria-hidden': true } : {})}
      sx={{
        display: 'block',
        width: '100%',
        height,
        border: 'none',
        // The scheme is pinned so a dark app does not paint its own white page behind a dark chart.
        ...(palette ? { bgcolor: palette.background, colorScheme: 'light' } : { bgcolor: 'common.white' }),
        ...(preview ? { pointerEvents: 'none' } : {}),
      }}
      data-testid="chat-artifact-frame"
    />
  );
}
