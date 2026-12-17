import { createContext, useCallback, useContext, useEffect, useState } from 'react';
import Box from '@mui/joy/Box';
import Chip from '@mui/joy/Chip';
import IconButton from '@mui/joy/IconButton';
import Sheet from '@mui/joy/Sheet';
import Stack from '@mui/joy/Stack';
import Tooltip from '@mui/joy/Tooltip';
import Typography from '@mui/joy/Typography';
import { useTheme } from '@mui/joy/styles';
import type { ChatArtifact, ChatArtifactView } from '@shared/chat';
import { ArtifactPublishControl } from './ArtifactPublishControl';
import { HtmlArtifactFrame } from './HtmlArtifactFrame';
import { CompiledArtifactFrame, isCompiledType } from './CompiledArtifactFrame';
import { ChevronIcon, GlobeIcon, PanelRightIcon, WarningIcon } from './icons';
import { thinScrollbarSx } from './layout';
import { type MermaidFailure, renderMermaidDiagram } from './mermaidDiagram';

/**
 * The artifact types this client DISPLAYS, as opposed to the ones it stores.
 *
 * Every type is parsed, saved and shown - this decides only whether the body is executed to
 * draw something. An artifact body is code a model wrote, and the two things that could run it
 * here are this renderer (which holds the preload bridge to a filesystem and a shell) and a
 * frame. So a type is on this list only when its content can be shown with no path from the
 * content to this process:
 *
 *  - 'html' runs in an opaque-origin frame with its own no-network CSP (HtmlArtifactFrame).
 *  - 'svg' is loaded through <img>, which does not execute script in an SVG at all - so a
 *    <script> or an onload= inside one is inert without needing a sanitizer to have caught it.
 *  - 'mermaid' is compiled to an SVG string in this process and then loaded through that same
 *    <img>, so it inherits the property rather than earning a second one.
 *  - 'react' and 'recharts' are compiled in main to an HTML document that needs no string evaluation,
 *    and that document runs in the same frame as 'html' (CompiledArtifactFrame). Its libraries are this
 *    app's own files, so the frame still admits no remote origin and no 'unsafe-eval'.
 *
 * Everything else is source text, which React escapes.
 *
 * MUST STAY IN STEP with DESKTOP_ARTIFACT_PROMPT in main/chat/artifacts/prompt.ts, which
 * advertises the MIME types this app can show.
 */
export const RENDERED_TYPES = new Set(['html', 'svg', 'mermaid', 'react', 'recharts']);

/**
 * What the type chip says. An unlisted type shows its raw value rather than being hidden.
 * Exported so the library panel labels a stored artifact the same way the transcript does.
 */
export const TYPE_LABEL: Record<string, string> = {
  html: 'HTML',
  svg: 'SVG',
  react: 'React',
  recharts: 'Chart',
  mermaid: 'Diagram',
  python: 'Python',
  code: 'Code',
  chess: 'Chess',
  lattice: 'Model',
  questmaster: 'Questmaster',
  quest: 'Quest',
  file: 'File',
  'blog-draft': 'Draft',
};

/**
 * Why a stored-but-unrendered type is only source here, said once on the card.
 *
 * Only for the types the web app genuinely does render: the user is looking at source where
 * they might reasonably have expected a picture, and "open it in the web app" is the actual
 * remedy. A plain code or python artifact gets nothing, because source is what it IS.
 */
export const SOURCE_ONLY_NOTE: Record<string, string> = {
  chess: 'Chess boards render in the web app.',
  lattice: 'Financial models render in the web app.',
};

/**
 * Why a diagram that WAS going to be drawn is showing its source instead. Separate from
 * SOURCE_ONLY_NOTE because the type is a rendered one: something specific went wrong, and
 * "open it in the web app" is only the right advice for one of the two reasons.
 */
export const MERMAID_FAILURE_NOTE: Record<MermaidFailure, string> = {
  invalid: 'This diagram could not be drawn - mermaid could not read its source.',
  'html-labels': 'This kind of diagram renders in the web app.',
  image: 'This diagram could not be drawn as a picture.',
};

/**
 * An SVG as a picture rather than as markup.
 *
 * Through `src`, never `dangerouslySetInnerHTML`: inlined into this document an SVG is live
 * markup in the renderer's own origin, and its `<script>` and event handlers run with the
 * preload bridge in reach. Loaded as an image it is a static picture - the format's scripting
 * and external references are inert by specification, so this needs no sanitizer to be right.
 * The renderer's CSP admits `data:` on img-src for exactly this shape.
 */
export function SvgArtifact({
  content,
  title,
  maxHeight = 420,
  testId = 'chat-artifact-svg',
  fill = false,
  onFailure,
}: {
  content: string;
  title: string;
  maxHeight?: number;
  testId?: string;
  /** Scale to the box it sits in, whatever its size, rather than to its own width under maxHeight. */
  fill?: boolean;
  onFailure?: () => void;
}) {
  const [failed, setFailed] = useState(false);
  if (failed) return null;

  return (
    <Box
      component="img"
      src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(content)}`}
      alt={title}
      onError={() => {
        setFailed(true);
        onFailure?.();
      }}
      sx={
        fill
          ? { display: 'block', width: '100%', height: '100%', objectFit: 'contain', p: 1.5 }
          : { display: 'block', maxWidth: '100%', maxHeight, m: '0 auto', p: 1.5 }
      }
      data-testid={testId}
    />
  );
}

/**
 * A mermaid source as the diagram it describes.
 *
 * Compiled here and handed to SvgArtifact, so the picture arrives through the `<img>` path
 * argued for above rather than as markup in this document. Re-compiled when the appearance
 * changes, because mermaid bakes its colors into the SVG and a light diagram on the dark UI
 * is the obvious wrong answer.
 *
 * Taller than a plain SVG artifact is allowed: a flowchart is usually a narrow column of
 * boxes, and at 420 the text in a ten-step one shrinks past reading. Still capped, because the
 * card sits in a transcript the user is scrolling through - past this it scales down, and the
 * web app is where a poster-sized diagram belongs.
 */
function MermaidArtifact({
  content,
  title,
  fill,
  onFailure,
}: {
  content: string;
  title: string;
  fill: boolean;
  onFailure: (reason: MermaidFailure | undefined) => void;
}) {
  const mode = useTheme().palette.mode === 'dark' ? 'dark' : 'light';
  const [svg, setSvg] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setSvg(null);
    // A streaming artifact is malformed until its last line arrives, so every attempt starts
    // from no verdict rather than inheriting the previous one.
    onFailure(undefined);

    void renderMermaidDiagram(content, mode).then(result => {
      if (cancelled) return;
      setSvg(result.ok ? result.svg : null);
      onFailure(result.ok ? undefined : result.reason);
    });

    return () => {
      cancelled = true;
    };
  }, [content, mode, onFailure]);

  if (!svg) return null;

  return (
    <SvgArtifact
      content={svg}
      title={title}
      maxHeight={640}
      fill={fill}
      testId="chat-artifact-mermaid"
      onFailure={() => onFailure('image')}
    />
  );
}

type OpenableArtifact = Pick<ChatArtifact, 'title' | 'content' | 'identifier'>;

/**
 * Opens an HTML artifact full-size in the active conversation's browser pane. A context rather
 * than a prop, as WebLinkContext is, so the memoized turns between ChatShell and the card do not
 * grow one; absent, the card offers no button.
 */
export const ArtifactBrowserContext = createContext<((artifact: OpenableArtifact) => void) | undefined>(undefined);

/**
 * Opens a transcript artifact in the pane beside the conversation (ChatShell's ArtifactPane), and
 * says where each one sits among its key's versions. Absent, as in the library, the card offers neither.
 */
export const ArtifactPaneContext = createContext<
  | {
      open: (artifactId: string, opener: HTMLElement) => void;
      versionOf: (artifactId: string) => { number: number; count: number } | undefined;
    }
  | undefined
>(undefined);

/**
 * Show `sessionId`'s pane, then hand main the artifact; main picks the url (see
 * BrowserManager.openArtifact). The pane is shown first because the open resolves only once the
 * page has loaded. A failed load arrives as the pane's own error state.
 */
export function openArtifactInSessionBrowser(
  artifact: OpenableArtifact,
  sessionId: string | null,
  showPane: () => void,
  open: typeof window.b4m.browser.openArtifact = request => window.b4m.browser.openArtifact(request)
): void {
  if (!sessionId) return;
  showPane();
  void open({
    sessionId,
    title: artifact.title,
    content: artifact.content,
    ...(artifact.identifier ? { artifactKey: artifact.identifier } : {}),
  }).catch(() => undefined);
}

/** The drawing's share of a filled card: whatever the footer leaves. */
const fillSx = { flex: 1, minHeight: 0 } as const;

/** Where the server's copy of this artifact ended up, in the words the outcome deserves. */
export function SaveStatus({ artifact }: { artifact: ChatArtifactView }) {
  const save = artifact.save;
  if (!save) return null;

  const text =
    save.status === 'saved'
      ? 'Saved to Bike4Mind'
      : save.status === 'disabled'
        ? (save.reason ?? 'Not saved')
        : `Saved on this machine only - ${save.reason ?? 'the server did not take a copy.'}`;

  return (
    <Typography
      level="body-xs"
      textColor={save.status === 'failed' ? 'warning.plainColor' : 'text.tertiary'}
      data-testid={`chat-artifact-save-${save.status}`}
    >
      {text}
    </Typography>
  );
}

/**
 * One artifact, as a card in the transcript.
 *
 * Boxed rather than set as a muted row, which is what separates it from the tool rows above it:
 * a tool call is something the reply DID on the way to an answer and collapses to one grey
 * line, while an artifact is the deliverable itself. The source disclosure below it borrows the
 * tool row's shape - a summary line and a chevron - so the two read as the same family.
 */
export function ArtifactCard({
  artifact,
  fill = false,
  showPublish = true,
  showFooter = true,
  onFailureChange,
}: {
  /** A reply's artifact carries the model's identifier; a library row does not. */
  artifact: ChatArtifactView & Pick<ChatArtifact, 'identifier' | 'writing'>;
  /**
   * Fill the box it is placed in, with the drawing taking every spare pixel: the library's opened
   * view, whose own header already names the artifact. A type drawn only as source shows it open.
   */
  fill?: boolean;
  /** False where the caller offers publishing itself, as the Artifacts place's actions row does. */
  showPublish?: boolean;
  /** False where the caller has its own Source control; a type with no drawing still shows its source. */
  showFooter?: boolean;
  /** Told why the drawing could not be shown, or undefined once it can; the pane hides Share on it. */
  onFailureChange?: (note: string | undefined) => void;
}) {
  const [showSource, setShowSource] = useState(() => fill && !RENDERED_TYPES.has(artifact.type));
  // Passed straight to MermaidArtifact as its failure callback: a useState setter is stable,
  // so the compile effect is not re-run by this component re-rendering.
  const [diagramFailure, setDiagramFailure] = useState<MermaidFailure | undefined>(undefined);
  const [previewFailure, setPreviewFailure] = useState<string | undefined>(undefined);
  const openInBrowser = useContext(ArtifactBrowserContext);
  const pane = useContext(ArtifactPaneContext);
  const paneVersion = pane && !artifact.writing ? pane.versionOf(artifact.id) : undefined;

  const handlePreviewFailure = useCallback((failure: string | undefined) => {
    setPreviewFailure(failure);
    if (failure) setShowSource(true);
  }, []);

  const rendered = RENDERED_TYPES.has(artifact.type) && !diagramFailure && !previewFailure;
  const note = rendered
    ? undefined
    : diagramFailure
      ? MERMAID_FAILURE_NOTE[diagramFailure]
      : SOURCE_ONLY_NOTE[artifact.type];

  useEffect(() => {
    onFailureChange?.(previewFailure ?? (diagramFailure ? MERMAID_FAILURE_NOTE[diagramFailure] : undefined));
  }, [onFailureChange, previewFailure, diagramFailure]);

  return (
    <Sheet
      variant="outlined"
      sx={
        fill
          ? { borderRadius: 'sm', overflow: 'hidden', height: '100%', display: 'flex', flexDirection: 'column' }
          : { borderRadius: 'sm', overflow: 'hidden', my: 1 }
      }
      data-testid="chat-artifact-card"
      data-artifact-type={artifact.type}
    >
      {!fill && (
        <Stack
          direction="row"
          spacing={1}
          alignItems="center"
          sx={{ px: 1.5, py: 1, borderBottom: '1px solid', borderColor: 'divider' }}
        >
          <Typography level="body-sm" fontWeight="lg" noWrap sx={{ flex: 1, minWidth: 0 }}>
            {artifact.title}
          </Typography>
          {paneVersion && paneVersion.count > 1 && (
            <Chip size="sm" variant="outlined" color="neutral" data-testid="chat-artifact-version-chip">
              v{paneVersion.number}
            </Chip>
          )}
          <Chip size="sm" variant="soft" color="neutral" data-testid="chat-artifact-type">
            {TYPE_LABEL[artifact.type] ?? artifact.type}
          </Chip>
          {pane && paneVersion && (
            <Tooltip title="Open beside the chat" size="sm">
              <IconButton
                size="sm"
                variant="plain"
                color="neutral"
                aria-label={`Open ${artifact.title} beside the chat`}
                sx={{ my: -0.75 }}
                onClick={event => pane.open(artifact.id, event.currentTarget)}
                data-testid="artifact-open-beside-btn"
              >
                <PanelRightIcon />
              </IconButton>
            </Tooltip>
          )}
          {openInBrowser && artifact.type === 'html' && !artifact.writing && (
            <Tooltip title="Open in browser" size="sm">
              <IconButton
                size="sm"
                variant="plain"
                color="neutral"
                aria-label="Open in browser"
                sx={{ my: -0.75 }}
                onClick={() =>
                  openInBrowser({ title: artifact.title, content: artifact.content, identifier: artifact.identifier })
                }
                data-testid="artifact-open-in-browser-btn"
              >
                <GlobeIcon />
              </IconButton>
            </Tooltip>
          )}
        </Stack>
      )}

      {/* A synced web reply still streaming this artifact: the header from its open tag, and no
          body until the tag closes, so the partial markup never shows. */}
      {artifact.writing ? (
        <Typography
          level="body-xs"
          textColor="text.tertiary"
          sx={{ px: 1.5, py: 1.25 }}
          data-testid="chat-artifact-writing"
        >
          Writing...
        </Typography>
      ) : (
        <ArtifactBody
          artifact={artifact}
          fill={fill}
          rendered={rendered}
          note={note}
          showFooter={showFooter}
          // A broken artifact is not offered for sharing: the recipient would open an error page.
          showPublish={showPublish && !previewFailure}
          previewFailure={previewFailure}
          onPreviewFailure={handlePreviewFailure}
          showSource={showSource}
          setShowSource={setShowSource}
          setDiagramFailure={setDiagramFailure}
        />
      )}
    </Sheet>
  );
}

function ArtifactBody({
  artifact,
  fill,
  rendered,
  note,
  showFooter,
  showPublish,
  previewFailure,
  onPreviewFailure,
  showSource,
  setShowSource,
  setDiagramFailure,
}: {
  artifact: ChatArtifactView & Pick<ChatArtifact, 'identifier'>;
  fill: boolean;
  rendered: boolean;
  note: string | undefined;
  showFooter: boolean;
  showPublish: boolean;
  previewFailure: string | undefined;
  onPreviewFailure: (note: string | undefined) => void;
  showSource: boolean;
  setShowSource: (open: boolean) => void;
  setDiagramFailure: (failure: MermaidFailure | undefined) => void;
}) {
  return (
    <>
      {/* Mermaid and the compiled types stay mounted through a failure, unlike the other two: the
          verdict comes from compiling the source, and a streaming artifact's source is malformed until the last
          line lands. Unmounting on the first bad parse would leave the finished diagram
          showing its own error note. */}
      {artifact.type === 'mermaid' ? (
        <Box sx={{ bgcolor: rendered ? 'background.level1' : undefined, ...(fill && rendered ? fillSx : {}) }}>
          <MermaidArtifact
            content={artifact.content}
            title={artifact.title}
            fill={fill}
            onFailure={setDiagramFailure}
          />
        </Box>
      ) : isCompiledType(artifact.type) ? (
        <Box sx={{ bgcolor: rendered ? 'background.level1' : undefined, ...(fill && rendered ? fillSx : {}) }}>
          <CompiledArtifactFrame
            type={artifact.type}
            content={artifact.content}
            title={artifact.title}
            fill={fill}
            onFailure={onPreviewFailure}
          />
        </Box>
      ) : (
        rendered && (
          <Box sx={{ bgcolor: 'background.level1', ...(fill ? fillSx : {}) }}>
            {artifact.type === 'html' ? (
              <HtmlArtifactFrame
                content={artifact.content}
                title={artifact.title}
                {...(fill ? { height: '100%' } : {})}
              />
            ) : (
              <SvgArtifact content={artifact.content} title={artifact.title} fill={fill} />
            )}
          </Box>
        )
      )}

      {(showFooter || !rendered) && (
        <Box
          sx={{
            px: 1.5,
            py: 1,
            ...(fill ? { minHeight: 0, overflowY: 'auto', ...thinScrollbarSx } : {}),
            ...(fill && !rendered ? fillSx : {}),
            ...(fill && rendered ? { borderTop: '1px solid', borderColor: 'divider' } : {}),
          }}
        >
          {previewFailure && (
            <Stack
              direction="row"
              spacing={0.75}
              role="alert"
              sx={{ mb: 0.5, color: 'warning.plainColor', '& svg': { flexShrink: 0, mt: '1px' } }}
              data-testid="chat-artifact-error"
            >
              <WarningIcon />
              <Typography level="body-xs" textColor="inherit" sx={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                {previewFailure}
              </Typography>
            </Stack>
          )}

          {note && (
            <Typography level="body-xs" textColor="text.tertiary" sx={{ mb: 0.5 }} data-testid="chat-artifact-note">
              {note}
            </Typography>
          )}

          <Box
            component="details"
            open={showSource}
            onToggle={event => setShowSource(event.currentTarget.open)}
            data-testid="chat-artifact-source"
          >
            <Stack
              component="summary"
              direction="row"
              spacing={0.75}
              alignItems="center"
              sx={{
                cursor: 'pointer',
                listStyle: 'none',
                color: 'text.tertiary',
                '&::-webkit-details-marker': { display: 'none' },
                '&:hover': { color: 'text.secondary' },
              }}
              data-testid="chat-artifact-source-summary"
            >
              <Typography level="body-xs" textColor="inherit">
                {rendered ? 'Source' : `${artifact.content.split('\n').length} lines`}
              </Typography>
              <Box sx={{ display: 'flex', opacity: 0.6 }}>
                <ChevronIcon open={showSource} />
              </Box>
            </Stack>

            {/* Plain text in a Typography, so React escapes it. The one place an artifact body is
              allowed into this document is as characters nobody parses as markup. */}
            <Typography
              level="body-xs"
              fontFamily="monospace"
              sx={{
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
                maxHeight: fill && !rendered ? 'none' : 360,
                overflowY: 'auto',
                mt: 0.5,
                ...thinScrollbarSx,
              }}
              textColor="text.secondary"
              data-testid="chat-artifact-source-text"
            >
              {artifact.content}
            </Typography>
          </Box>

          <Box sx={{ mt: 0.5 }}>
            <SaveStatus artifact={artifact} />
          </Box>

          {/* Sharing sits below saving and reads as a separate act, because it is one: the row
            above happened on its own as the turn finished, and nothing below here happens
            until the user asks for it. */}
          {showPublish && (
            <Box sx={{ mt: 0.5 }}>
              <ArtifactPublishControl artifact={artifact} />
            </Box>
          )}
        </Box>
      )}
    </>
  );
}

/**
 * A reply's artifacts. `showPublish` is false on a reply mirrored from a web chat: the artifact
 * already belongs to the web notebook, and publishing it from here would file a second, desktop
 * copy of it.
 */
export function ArtifactList({ artifacts, showPublish = true }: { artifacts: ChatArtifact[]; showPublish?: boolean }) {
  if (artifacts.length === 0) return null;

  return (
    <Box data-testid="chat-artifact-list">
      {artifacts.map(artifact => (
        <ArtifactCard key={artifact.id} artifact={artifact} showPublish={showPublish} />
      ))}
    </Box>
  );
}
