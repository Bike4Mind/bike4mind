import { useCallback, useEffect, useRef, useState } from 'react';
import Box from '@mui/joy/Box';
import IconButton from '@mui/joy/IconButton';
import Link from '@mui/joy/Link';
import Sheet from '@mui/joy/Sheet';
import Skeleton from '@mui/joy/Skeleton';
import Stack from '@mui/joy/Stack';
import Tooltip from '@mui/joy/Tooltip';
import Typography from '@mui/joy/Typography';
import type { ChatMedia, ChatMessage, ChatWebFile, ChatWebMedia, ChatWebParts } from '@shared/chat';
import { formatBytes } from './Attachments';
import { DocumentIcon, DownloadIcon, ImageIcon, WarningIcon } from './icons';
import { ImageViewer } from './ImageViewer';
import { MediaAttachments } from './MediaAttachment';

/**
 * The files and media of a message mirrored from a Bike4Mind web chat. They stay on the web until
 * the message is drawn; main then signs, downloads and keeps them (main/claudeImport/webParts.ts).
 */

/** Placeholder box for an image whose size the web did not record (px). */
const PLACEHOLDER_WIDTH = 320;
const PLACEHOLDER_HEIGHT = 200;
/** Side of an attached image's thumbnail tile (px). */
const TILE = 72;
const INLINE_IMAGE = /^image\/(png|jpeg|gif|webp)$/;

/** How one file or media item stands, from the stored parts plus the last resolve. */
export type WebPartState = 'ready' | 'loading' | 'failed' | 'offline' | 'missing';

interface Resolution {
  web: ChatWebParts | undefined;
  failed: ReadonlySet<string>;
  offline: boolean;
  loading: boolean;
}

function fileNeedsResolve(file: ChatWebFile): boolean {
  if (file.missing) return false;
  return !file.name || (INLINE_IMAGE.test(file.mimeType ?? '') && !file.mediaUrl);
}

function mediaNeedsResolve(entry: ChatWebMedia): boolean {
  return entry.kind !== 'file' && !entry.mediaUrl;
}

export function webPartsNeedResolve(web: ChatWebParts | undefined): boolean {
  return !!web && ((web.files ?? []).some(fileNeedsResolve) || (web.media ?? []).some(mediaNeedsResolve));
}

/** The items still to fetch, as one string: a new one arriving mid-stream re-runs the resolve. */
function pendingKeys(web: ChatWebParts | undefined): string {
  if (!web) return '';
  return [
    ...(web.files ?? []).filter(fileNeedsResolve).map(file => file.id),
    ...(web.media ?? []).filter(mediaNeedsResolve).map(entry => entry.key),
  ].join('\n');
}

function isOnline(): boolean {
  return typeof navigator === 'undefined' || navigator.onLine !== false;
}

/**
 * Resolves what of a mirrored message is not local yet, once when it is drawn and again on
 * `retry`. The thread is windowed, so being drawn is being near the viewport.
 */
export function useWebParts(sessionId: string | null, message: ChatMessage): Resolution & { retry: () => void } {
  const [state, setState] = useState<Resolution>(() => ({
    web: message.web,
    failed: new Set(),
    offline: false,
    loading: webPartsNeedResolve(message.web),
  }));
  const [attempt, setAttempt] = useState(0);
  /** Set by Try again for the next run only: main then skips its failure backoff. */
  const forceNext = useRef(false);

  useEffect(() => {
    setState(current => ({ ...current, web: message.web }));
  }, [message.web]);

  const pending = pendingKeys(message.web);
  const needs = pending !== '';
  useEffect(() => {
    const resolve = window.b4m?.claudeImport?.resolveWebParts;
    if (!sessionId || !needs || !resolve) {
      setState(current => (current.loading ? { ...current, loading: false } : current));
      return;
    }
    if (!isOnline()) {
      setState(current => ({ ...current, loading: false, offline: true }));
      return;
    }
    let live = true;
    const retry = forceNext.current;
    forceNext.current = false;
    setState(current => ({ ...current, loading: true, failed: new Set(), offline: false }));
    resolve(sessionId, message.id, retry)
      .then(result => {
        if (!live) return;
        setState({
          web: result.web ?? message.web,
          failed: new Set(result.failed),
          offline: result.offline,
          loading: false,
        });
      })
      .catch(() => {
        if (live) setState(current => ({ ...current, loading: false, offline: !isOnline() }));
      });
    return () => {
      live = false;
    };
    // `attempt` re-runs it for Try again; message.web is read through `pending`.
  }, [sessionId, message.id, pending, attempt]);

  const retry = useCallback(() => {
    forceNext.current = true;
    setAttempt(value => value + 1);
  }, []);

  // Back online after an offline resolve: try again without waiting for a remount. Offline is
  // never backed off, so this needs no force.
  useEffect(() => {
    if (!state.offline || !needs) return;
    const again = () => setAttempt(value => value + 1);
    window.addEventListener('online', again);
    return () => window.removeEventListener('online', again);
  }, [state.offline, needs]);

  return { ...state, retry };
}

function stateOf(
  id: string,
  ready: boolean,
  missing: boolean,
  resolution: Pick<Resolution, 'failed' | 'offline' | 'loading'>
): WebPartState {
  if (missing) return 'missing';
  if (ready) return 'ready';
  if (resolution.failed.has(id)) return 'failed';
  if (resolution.offline) return 'offline';
  // Settled without this item and without saying why (a local copy, a store error): it is not coming.
  return resolution.loading ? 'loading' : 'failed';
}

function openWebPart(sessionId: string | null, messageId: string, ref: string): void {
  if (sessionId) void window.b4m?.claudeImport?.openWebPart?.(sessionId, messageId, ref);
}

/** `{TYPE} - {size}`, the upper-case extension or `File`. */
export function attachedFileMeta(file: Pick<ChatWebFile, 'name' | 'byteSize'>): string {
  const type = extensionOf(file.name ?? '').toUpperCase() || 'File';
  return file.byteSize !== undefined ? `${type} - ${formatBytes(file.byteSize)}` : type;
}

/** A generated file's kind, in words where there are any. */
export function generatedFileLabel(name: string): string {
  const extension = extensionOf(name);
  if (extension === 'xlsx' || extension === 'csv') return 'Spreadsheet';
  if (extension === 'docx' || extension === 'pdf') return 'Document';
  return extension.toUpperCase() || 'File';
}

function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

function placeholderText(state: Exclude<WebPartState, 'ready' | 'missing'>, kind: 'image' | 'audio'): string {
  if (kind === 'audio') {
    if (state === 'failed') return 'Could not load this clip.';
    return state === 'offline' ? 'Clip not downloaded. Reconnect to load it.' : 'Loading clip';
  }
  if (state === 'failed') return 'Could not load this image.';
  return state === 'offline' ? 'Image not downloaded. Reconnect to load it.' : 'Loading image';
}

/**
 * An image that is not on this computer yet: a Skeleton while it loads, a Try again when it could
 * not be read, and a note when there is no network to read it over.
 */
export function WebImagePlaceholder({
  state,
  onRetry,
  size = 'full',
  kind = 'image',
}: {
  state: Exclude<WebPartState, 'ready' | 'missing'>;
  onRetry: () => void;
  size?: 'full' | 'tile';
  kind?: 'image' | 'audio';
}) {
  const tile = size === 'tile';
  const box = tile
    ? { width: TILE, height: TILE }
    : { width: PLACEHOLDER_WIDTH, maxWidth: '100%', height: PLACEHOLDER_HEIGHT };
  const text = placeholderText(state, kind);

  if (state === 'loading') {
    return (
      <Box role="img" aria-label={text} sx={{ position: 'relative', ...box }} data-testid="web-image-loading">
        <Skeleton variant="rectangular" sx={{ ...box, borderRadius: 'sm' }} />
      </Box>
    );
  }

  const body = (
    <Sheet
      variant="soft"
      color="neutral"
      role="img"
      aria-label={text}
      sx={{
        ...box,
        borderRadius: 'sm',
        border: '1px solid',
        borderColor: 'divider',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 0.75,
        color: 'text.tertiary',
        textAlign: 'center',
        px: tile ? 0 : 2,
      }}
      data-testid={state === 'failed' ? 'web-image-failed' : 'web-image-offline'}
    >
      {state === 'failed' ? <WarningIcon /> : <ImageIcon />}
      {!tile && (
        <Typography level="body-xs" textColor="text.tertiary">
          {text}
        </Typography>
      )}
      {state === 'failed' && (
        <Link
          component="button"
          type="button"
          level="body-xs"
          color="neutral"
          underline="always"
          onClick={onRetry}
          data-testid="web-image-retry-btn"
        >
          Try again
        </Link>
      )}
    </Sheet>
  );
  return tile ? (
    <Tooltip title={text} size="sm">
      {body}
    </Tooltip>
  ) : (
    body
  );
}

/**
 * A file from the web rather than this app's attachment store: a thumbnail for an image, else a
 * name-and-type card. `available` false is a file the web no longer has.
 */
export function WebFileTile({
  name,
  mimeType,
  byteSize,
  url,
  available,
  state,
  onOpen,
  onRetry,
}: {
  name: string;
  mimeType?: string;
  byteSize?: number;
  /** The local copy of an image. */
  url?: string;
  available: boolean;
  state: WebPartState;
  onOpen: () => void;
  onRetry: () => void;
}) {
  const [viewing, setViewing] = useState(false);
  const image = INLINE_IMAGE.test(mimeType ?? '');

  if (available && image) {
    if (!url || state !== 'ready') {
      return (
        <WebImagePlaceholder
          state={state === 'failed' || state === 'offline' ? state : 'loading'}
          onRetry={onRetry}
          size="tile"
        />
      );
    }
    return (
      <>
        <Tooltip title={name} size="sm">
          <Box
            component="button"
            type="button"
            onClick={() => setViewing(true)}
            aria-label={`View ${name}`}
            sx={{ p: 0, border: 'none', bgcolor: 'transparent', cursor: 'zoom-in', display: 'block' }}
            data-testid="web-file-image-btn"
          >
            <Box
              component="img"
              src={url}
              alt={name}
              sx={{
                width: TILE,
                height: TILE,
                objectFit: 'cover',
                display: 'block',
                borderRadius: 'sm',
                border: '1px solid',
                borderColor: 'divider',
              }}
            />
          </Box>
        </Tooltip>
        <ImageViewer src={url} alt={name} open={viewing} onClose={() => setViewing(false)} />
      </>
    );
  }

  return (
    <Sheet
      variant="outlined"
      component={available ? 'button' : 'div'}
      {...(available ? { type: 'button', onClick: onOpen } : {})}
      sx={{
        display: 'flex',
        alignItems: 'center',
        gap: 1,
        px: 1.25,
        py: 0.75,
        borderRadius: 'sm',
        maxWidth: 240,
        textAlign: 'left',
        font: 'inherit',
        color: 'inherit',
        cursor: available ? 'pointer' : 'default',
        opacity: available ? 1 : 0.7,
        ...(available ? { '&:hover': { bgcolor: 'background.level1' } } : {}),
      }}
      data-testid="web-file-tile"
      data-available={available}
    >
      <Box sx={{ color: 'text.tertiary', display: 'grid', flexShrink: 0 }}>
        <DocumentIcon />
      </Box>
      <Stack sx={{ minWidth: 0 }}>
        <Typography level="body-xs" fontWeight="md" noWrap title={name} data-testid="web-file-name">
          {name}
        </Typography>
        <Typography level="body-xs" textColor="text.tertiary" noWrap data-testid="web-file-meta">
          {available ? attachedFileMeta({ name, byteSize }) : 'No longer available'}
        </Typography>
      </Stack>
    </Sheet>
  );
}

/** The files attached to a web prompt, in the slot a local prompt's attachments take. */
export function WebFileRow({ sessionId, message }: { sessionId: string | null; message: ChatMessage }) {
  const resolution = useWebParts(sessionId, message);
  const files = resolution.web?.files ?? [];
  if (files.length === 0) return null;
  return (
    <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap data-testid="web-file-row">
      {files.map(file => (
        <WebFileTile
          key={file.id}
          name={file.name ?? 'Attached file'}
          {...(file.mimeType ? { mimeType: file.mimeType } : {})}
          {...(file.byteSize !== undefined ? { byteSize: file.byteSize } : {})}
          {...(file.mediaUrl ? { url: file.mediaUrl } : {})}
          available={!file.missing}
          state={stateOf(
            file.id,
            !!file.name && (!INLINE_IMAGE.test(file.mimeType ?? '') || !!file.mediaUrl),
            !!file.missing,
            resolution
          )}
          onOpen={() => openWebPart(sessionId, message.id, file.id)}
          onRetry={resolution.retry}
        />
      ))}
    </Stack>
  );
}

/** A generated file the thread cannot play: its name, kind and a Download button. */
function GeneratedFileTile({ name, onDownload }: { name: string; onDownload: () => void }) {
  return (
    <Sheet
      variant="outlined"
      sx={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 1,
        pl: 1.25,
        pr: 0.5,
        py: 0.5,
        borderRadius: 'sm',
        maxWidth: '100%',
      }}
      data-testid="web-generated-file"
    >
      <Box sx={{ color: 'text.tertiary', display: 'grid', flexShrink: 0 }}>
        <DocumentIcon />
      </Box>
      <Stack sx={{ minWidth: 0 }}>
        <Typography level="body-xs" fontWeight="md" noWrap title={name}>
          {name}
        </Typography>
        <Typography level="body-xs" textColor="text.tertiary" noWrap>
          {generatedFileLabel(name)}
        </Typography>
      </Stack>
      <IconButton
        size="sm"
        variant="plain"
        color="neutral"
        aria-label={`Download ${name}`}
        onClick={onDownload}
        data-testid="web-generated-file-download-btn"
      >
        <DownloadIcon />
      </IconButton>
    </Sheet>
  );
}

/**
 * The media a web reply generated, under the reply: images and clips inline once downloaded,
 * placeholders until then, other files as tiles. `caption` is what the image was asked for.
 */
export function WebMediaList({
  sessionId,
  message,
  caption,
}: {
  sessionId: string | null;
  message: ChatMessage;
  caption: string;
}) {
  const resolution = useWebParts(sessionId, message);
  const media = resolution.web?.media ?? [];
  if (media.length === 0) return null;
  return (
    <Stack spacing={1} sx={{ mt: 1 }} data-testid="web-media-list">
      {media.map(entry => {
        if (entry.kind === 'file') {
          return (
            <Box key={entry.key}>
              <GeneratedFileTile name={entry.key} onDownload={() => openWebPart(sessionId, message.id, entry.key)} />
            </Box>
          );
        }
        if (entry.mediaUrl) {
          const item: ChatMedia = {
            kind: entry.kind,
            url: entry.mediaUrl,
            mimeType: entry.mimeType,
            byteLength: entry.byteLength ?? 0,
            caption,
          };
          return <MediaAttachments key={entry.key} media={[item]} nameHint="image" variant="full" />;
        }
        const state = stateOf(entry.key, false, false, resolution);
        return (
          <WebImagePlaceholder
            key={entry.key}
            state={state === 'failed' || state === 'offline' ? state : 'loading'}
            onRetry={resolution.retry}
            kind={entry.kind}
          />
        );
      })}
    </Stack>
  );
}
