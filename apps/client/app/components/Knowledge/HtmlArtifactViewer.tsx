import HighlightedCode from '@client/app/components/common/HighlightedCode';
import React, { useState, useEffect, useMemo, useRef } from 'react';
import { Box, Typography, Alert, CircularProgress, Stack, Tabs, TabPanel } from '@mui/joy';
import ArtifactModeTabs from '@client/app/components/common/ArtifactModeTabs';
import { type HtmlArtifact } from '@bike4mind/common';
import { validateArtifactContent } from '@bike4mind/server-utils/app/utils/artifactParser';
import { sanitizeHtmlForIframe, absolutizeBlessedScripts } from '@client/app/utils/htmlSanitizer';
import { whiteAlpha } from '@client/app/utils/themes/colors';
import WarningIcon from '@mui/icons-material/Warning';

interface HtmlArtifactViewerProps {
  artifact: HtmlArtifact;
  onError?: (error: string) => void;
  /** The artifact was handed to the sandbox to draw. */
  onReady?: () => void;
  /** Drop the Preview/Code strip, for a host that has its own source toggle. */
  chromeless?: boolean;
  /**
   * Runs the markup as it was written, event-handler attributes included, as its published page does. For a look
   * before publishing, which must not hide anything. The sandbox iframe and its route CSP hold it, as they already
   * hold the scripts of every artifact.
   */
  asWritten?: boolean;
}

// Generate the HTML the sandbox runs. Delegates to the shared
// sanitizer (see utils/htmlSanitizer.ts). The full-panel viewer opts into
// scripts (`allowScripts`) so interactive artifacts run; the iframe sandbox
// + the /api/artifact-sandbox route CSP are the security boundary.
const generateSandboxHTML = (htmlContent: string, asWritten: boolean) => {
  const source = absolutizeBlessedScripts(htmlContent);
  const { cleanHtml, isCompleteDocument } = asWritten
    ? { cleanHtml: source, isCompleteDocument: /<!doctype|<html/i.test(source) }
    : sanitizeHtmlForIframe(source, { allowScripts: true });

  // Wrap in a complete HTML document if it's not already
  if (isCompleteDocument) {
    return cleanHtml;
  }

  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>HTML Artifact</title>
  <style>
    body {
      margin: 0;
      padding: 16px;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Roboto', sans-serif;
      line-height: 1.6;
    }
    * {
      box-sizing: border-box;
    }
  </style>
</head>
<body>
  ${cleanHtml}
</body>
</html>`;
};

const HtmlArtifactViewer: React.FC<HtmlArtifactViewerProps> = ({
  artifact,
  onError,
  onReady,
  chromeless = false,
  asWritten = false,
}) => {
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // loadCount drives iframe key - incrementing it remounts the iframe so the
  // sandbox reloads and accepts fresh content when the artifact changes.
  const [loadCount, setLoadCount] = useState(0);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const sanitizedHTMLRef = useRef<string | null>(null);
  const onReadyRef = useRef(onReady);
  useEffect(() => {
    onReadyRef.current = onReady;
  }, [onReady]);

  const validation = useMemo(() => {
    // Publishing accepts a fragment and wraps it, so a look before publishing must draw one too.
    if (asWritten) return { isValid: true, errors: [] };
    return validateArtifactContent(artifact.type, artifact.content);
  }, [artifact.content, artifact.type, asWritten]);

  const sanitizedHTML = useMemo(() => {
    if (!validation.isValid) return null;
    return generateSandboxHTML(artifact.content, asWritten);
  }, [artifact.content, asWritten, validation.isValid]);

  useEffect(() => {
    if (!validation.isValid) {
      const errorMsg = `Invalid HTML artifact: ${validation.errors.join(', ')}`;
      setError(errorMsg);
      onError?.(errorMsg);
    } else {
      setError(null);
    }
  }, [validation.isValid, validation.errors, onError]);

  // When content changes, queue a fresh sandbox load.
  useEffect(() => {
    if (!sanitizedHTML) return;
    sanitizedHTMLRef.current = sanitizedHTML;
    setIsLoading(true);
    setLoadCount(c => c + 1);
  }, [sanitizedHTML]);

  // Listen for the sandbox ready signal, then deliver the artifact HTML.
  // /api/artifact-sandbox carries its own per-route CSP (style-src https:) so
  // HTML artifacts can load CDN stylesheets without widening the global app CSP.
  // The check event.source !== iframeRef.current?.contentWindow ensures only the
  // current iframe's postMessage is accepted (works even without allow-same-origin).
  useEffect(() => {
    const handler = (event: MessageEvent) => {
      if (event.source !== iframeRef.current?.contentWindow) return;
      if (event.data?.type !== 'artifact-sandbox-ready') return;
      if (!sanitizedHTMLRef.current) return;
      iframeRef.current?.contentWindow?.postMessage({ type: 'artifact-html', content: sanitizedHTMLRef.current }, '*');
      setIsLoading(false);
      onReadyRef.current?.();
    };

    window.addEventListener('message', handler);
    return () => window.removeEventListener('message', handler);
  }, []);

  const handleError = () => {
    const errorMsg = 'Failed to load HTML content';
    setError(errorMsg);
    onError?.(errorMsg);
    setIsLoading(false);
  };

  // Show error if validation failed - but still display the content
  const hasValidationErrors = !validation.isValid;

  if (error) {
    return (
      <Alert color="danger">
        <Typography level="title-sm">HTML Content Error</Typography>
        <Typography level="body-sm" sx={{ mt: 1 }}>
          {error}
        </Typography>
      </Alert>
    );
  }

  return (
    <Box sx={{ width: '100%', height: '100%', display: 'flex', flexDirection: 'column', position: 'relative' }}>
      {hasValidationErrors && (
        <Alert
          color="danger"
          sx={{
            m: 2,
            flexShrink: 0,
            bgcolor: 'danger.700',
            borderColor: 'danger.500',
            '& .MuiAlert-startDecorator': { color: 'danger.100' },
          }}
        >
          <Stack spacing={1}>
            <Typography level="title-sm" startDecorator={<WarningIcon />} sx={{ color: 'danger.50' }}>
              Invalid HTML Content
            </Typography>
            <Typography level="body-sm" sx={{ color: 'danger.100' }}>
              {validation.errors.join(', ')}
            </Typography>
            <Typography level="body-xs" sx={{ mt: 1, fontStyle: 'italic', color: 'danger.200' }}>
              The HTML code has validation errors. It may not render correctly.
            </Typography>
          </Stack>
        </Alert>
      )}

      {/* Preview/Code, the same strip React and Mermaid carry - until this existed, an
          HTML artifact's source could not be read anywhere in the app. */}
      <Tabs
        defaultValue="preview"
        sx={{ flex: 1, display: 'flex', flexDirection: 'column', minHeight: 0, bgcolor: 'transparent' }}
      >
        {!chromeless && (
          <Box sx={{ borderBottom: '1px solid', borderColor: 'divider', px: 2, py: 1, flexShrink: 0 }}>
            <ArtifactModeTabs
              previewValue="preview"
              codeValue="code"
              previewTestId="html-artifact-preview-tab"
              codeTestId="html-artifact-code-tab"
            />
          </Box>
        )}

        <TabPanel value="preview" sx={{ flex: 1, minHeight: 0, p: 0 }}>
          {/* White for the same reason the inline preview is: the iframe is transparent
              unless the artifact sets its own background, so this Box is the page the
              artifact renders on. */}
          <Box sx={{ width: '100%', height: '100%', position: 'relative', minHeight: 0, bgcolor: '#FFFFFF' }}>
            {isLoading && (
              <Box
                sx={{
                  position: 'absolute',
                  top: 0,
                  left: 0,
                  right: 0,
                  bottom: 0,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  backgroundColor: whiteAlpha[0][80],
                  zIndex: 1,
                }}
              >
                <CircularProgress size="sm" />
              </Box>
            )}

            {loadCount > 0 && (
              <iframe
                key={loadCount}
                ref={iframeRef}
                src="/api/artifact-sandbox"
                title={artifact.title}
                // Web Audio (AudioContext) is gated by the autoplay Permissions Policy,
                // which defaults to self-only and denies this opaque-origin sandbox iframe.
                // Without this grant, an interactive artifact's "play" button resumes a
                // context that never produces sound.
                allow="autoplay"
                onError={handleError}
                style={{
                  width: '100%',
                  height: '100%',
                  border: 'none',
                  borderRadius: '4px',
                }}
                sandbox="allow-scripts"
              />
            )}
          </Box>
        </TabPanel>

        <TabPanel value="code" sx={{ flex: 1, minHeight: 0, p: 0, overflow: 'auto' }}>
          {/* The artifact's own markup, not the sanitized copy the iframe runs: the reader
              wants what the model wrote, not what the sandbox allowed through. */}
          <HighlightedCode code={artifact.content} language="html" customStyle={{ minHeight: '100%' }} wrapLongLines />
        </TabPanel>
      </Tabs>
    </Box>
  );
};

export default HtmlArtifactViewer;
