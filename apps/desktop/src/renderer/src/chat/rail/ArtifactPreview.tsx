import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import Box from '@mui/joy/Box';
import type { ChatArtifactSummary } from '@shared/chat';
import { ArtifactThumbnail } from '../ArtifactThumbnail';
import { avatarColors, initialOf } from '../artifactLibrary';
import type { ArtifactsApi, CardBody } from './useArtifactsFeed';

/** The first letter on a muted tint: what a thumbnail shows when there is nothing it can draw. */
export function InitialAvatar({
  id,
  title,
  mode,
  size,
}: {
  id: string;
  title: string;
  mode: 'light' | 'dark';
  size: number;
}) {
  const avatar = avatarColors(id, mode);
  return (
    <Box
      sx={{
        width: size,
        height: size,
        flexShrink: 0,
        borderRadius: size > 30 ? 'md' : 'sm',
        display: 'grid',
        placeItems: 'center',
        bgcolor: avatar.background,
        color: avatar.color,
        fontSize: size > 30 ? 17 : 12,
        fontWeight: 600,
        userSelect: 'none',
      }}
      data-testid="artifacts-place-avatar"
    >
      {initialOf(title)}
    </Box>
  );
}

const DRAWABLE = new Set(['html', 'svg', 'mermaid']);

type LoadThumbnail = (id: string) => Promise<string | null>;
export const ArtifactThumbnailContext = createContext<LoadThumbnail>(async () => null);

/** One read per artifact, shared by every place that draws it; a reload or account change starts over. */
export function useThumbnailLoader(
  api: Pick<ArtifactsApi, 'readArtifactThumbnail'>,
  accountKey: string,
  reload: number
): LoadThumbnail {
  return useMemo(() => {
    const reads = new Map<string, Promise<string | null>>();
    return (id: string) => {
      const known = reads.get(id);
      if (known) return known;
      const read = api.readArtifactThumbnail(id).catch(() => null);
      reads.set(id, read);
      return read;
    };
    // accountKey and reload are what invalidate the cache.
  }, [api, accountKey, reload]);
}

/**
 * The page's stored thumbnail once `near`, and a request for the content preview only when there is
 * no thumbnail to draw: running a live page is the expensive way to fill the box.
 */
export function useCardPreview(
  summary: ChatArtifactSummary,
  near: boolean,
  onNear: (id: string, near: boolean) => void
): string | null {
  const load = useContext(ArtifactThumbnailContext);
  const { id } = summary;
  const hasThumbnail = summary.live?.hasThumbnail ?? false;
  const [image, setImage] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const needsBody = !hasThumbnail || failed;

  useEffect(() => {
    setFailed(false);
    if (!hasThumbnail) setImage(null);
  }, [hasThumbnail, load]);
  useEffect(() => {
    if (!near || !hasThumbnail) return;
    let current = true;
    void load(id).then(result => {
      if (!current) return;
      setImage(result);
      setFailed(result === null);
    });
    return () => {
      current = false;
    };
  }, [near, hasThumbnail, id, load]);

  const latest = useRef(onNear);
  latest.current = onNear;
  useEffect(() => {
    latest.current(id, near && needsBody);
    return () => latest.current(id, false);
  }, [id, near, needsBody]);
  return image;
}

const SCROLL_MS = 6000;
/** Runs inside the sandboxed frame, the only place that knows how tall the page is. A short page stays put. */
const AUTO_SCROLL = `<script>setTimeout(function(){var e=document.scrollingElement,m=e?e.scrollHeight-innerHeight:0;if(m<=0)return;var s=performance.now();(function step(t){var p=Math.min(1,Math.max(0,(t-s)/${SCROLL_MS}));scrollTo({top:m*p,behavior:'instant'});if(p<1)requestAnimationFrame(step)})(s)},400)</script>`;

/**
 * What a preview box draws: the live page's stored thumbnail, else the artifact's own rendering,
 * else the initial avatar. Source text over a card is not a preview, so a type with no drawing
 * falls to the avatar. A page only runs while `near` the viewport: every frame is a live document.
 */
export function ArtifactPreview({
  summary,
  body,
  image,
  near,
  mode,
  avatarSize,
  autoScroll = false,
}: {
  summary: ChatArtifactSummary;
  body: CardBody | undefined;
  /** The stored thumbnail as a data: URL. */
  image: string | null;
  near: boolean;
  mode: 'light' | 'dark';
  avatarSize: number;
  /** Slowly scroll a long page. It needs the running page, so that outranks the thumbnail here. */
  autoScroll?: boolean;
}) {
  const drawable =
    DRAWABLE.has(summary.type) && body?.state === 'ready' && (near || body.artifact.type !== 'html')
      ? body.artifact
      : null;
  const running = autoScroll && drawable?.type === 'html' ? drawable : null;
  const scrolling = useMemo(() => running && { ...running, content: running.content + AUTO_SCROLL }, [running]);
  const artifact = scrolling ?? (image ? null : drawable);
  const avatar = (
    <Box sx={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center' }}>
      <InitialAvatar id={summary.id} title={summary.title} mode={mode} size={avatarSize} />
    </Box>
  );
  return (
    <Box
      aria-hidden="true"
      sx={{ position: 'absolute', inset: 0, overflow: 'hidden' }}
      data-testid="artifacts-place-preview"
      data-source={artifact ? 'content' : image ? 'thumbnail' : 'avatar'}
    >
      {artifact ? (
        <ArtifactThumbnail artifact={artifact} mode={mode} fallback={avatar} />
      ) : image ? (
        <Box
          component="img"
          src={image}
          alt=""
          draggable={false}
          sx={{ width: '100%', height: '100%', objectFit: 'cover', objectPosition: 'top', display: 'block' }}
        />
      ) : (
        avatar
      )}
    </Box>
  );
}

export function isDrawable(type: string): boolean {
  return DRAWABLE.has(type);
}
