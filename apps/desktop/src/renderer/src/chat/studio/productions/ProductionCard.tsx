import { useEffect, useRef, useState } from 'react';
import Box from '@mui/joy/Box';
import IconButton from '@mui/joy/IconButton';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import type { ProductionsApi, ProductionSummary } from '@shared/productions';
import { TrashIcon, VideoIcon } from '../../icons';
import { studioColor, studioFocusSx, studioPanelSx, studioRadius, studioTransitionSx } from '../design/studioTokens';
import { formatUpdated } from './ProductionExport';
import { useProductionPoster } from './useProductions';

/** True once the element has come near the viewport; always true where IntersectionObserver is missing. */
function useNearViewport<T extends Element>() {
  const ref = useRef<T | null>(null);
  const [near, setNear] = useState(() => typeof IntersectionObserver === 'undefined');
  useEffect(() => {
    const node = ref.current;
    if (near || !node) return;
    const observer = new IntersectionObserver(
      entries => {
        if (entries.some(entry => entry.isIntersecting)) {
          setNear(true);
          observer.disconnect();
        }
      },
      { rootMargin: '200px' }
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [near]);
  return { ref, near };
}

function ProductionPoster({ api, id }: { api: Pick<ProductionsApi, 'poster'>; id: string }) {
  const { ref, near } = useNearViewport<HTMLDivElement>();
  const poster = useProductionPoster(api, id, near);
  const [failedUrl, setFailedUrl] = useState<string>();
  const posterUrl = poster.status === 'ready' ? poster.media.url : undefined;
  return (
    <Box
      ref={ref}
      sx={{
        position: 'relative',
        width: '100%',
        aspectRatio: '16 / 9',
        flexShrink: 0,
        overflow: 'hidden',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        borderRadius: studioRadius('sm'),
        bgcolor: studioColor('sunken'),
        color: studioColor('text-muted'),
      }}
      data-testid={`studio-productions-poster-${id}`}
    >
      {posterUrl && posterUrl !== failedUrl ? (
        <Box
          component="img"
          src={posterUrl}
          alt=""
          onError={() => setFailedUrl(posterUrl)}
          // Out of flow, so the picture's own size can never stretch the 16:9 frame.
          sx={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover' }}
          data-testid={`studio-productions-poster-img-${id}`}
        />
      ) : poster.status !== 'loading' ? (
        <Box component="span" sx={{ display: 'flex' }} data-testid={`studio-productions-poster-placeholder-${id}`}>
          <VideoIcon />
        </Box>
      ) : null}
    </Box>
  );
}

export function ProductionCard({
  api,
  item,
  typeLabel,
  onOpen,
  onDelete,
}: {
  api: Pick<ProductionsApi, 'poster'>;
  item: ProductionSummary;
  typeLabel: string;
  onOpen: () => void;
  onDelete: () => void;
}) {
  return (
    <Box
      sx={{
        ...studioPanelSx,
        ...studioTransitionSx,
        position: 'relative',
        display: 'flex',
        minWidth: 0,
        '&:hover': { bgcolor: studioColor('hover') },
      }}
    >
      <Box
        component="button"
        type="button"
        onClick={onOpen}
        sx={{
          ...studioFocusSx,
          display: 'flex',
          flexDirection: 'column',
          gap: 1,
          flex: 1,
          minWidth: 0,
          p: 1.5,
          textAlign: 'left',
          font: 'inherit',
          cursor: 'pointer',
          border: 0,
          borderRadius: studioRadius('lg'),
          bgcolor: 'transparent',
          color: studioColor('text'),
        }}
        data-testid={`studio-productions-row-${item.id}`}
      >
        <ProductionPoster key={item.updatedAt} api={api} id={item.id} />
        {/* The right padding keeps the text clear of the delete button laid over this corner. */}
        <Stack spacing={0.5} sx={{ width: '100%', minWidth: 0, pr: '2.5rem' }}>
          <Typography level="title-sm" noWrap title={item.title} sx={{ color: studioColor('text-strong') }}>
            {item.title}
          </Typography>
          <Typography level="body-xs" noWrap sx={{ color: studioColor('text-muted') }}>
            {typeLabel} {'\u00b7'} Updated {formatUpdated(item.updatedAt)}
          </Typography>
        </Stack>
      </Box>
      <IconButton
        size="sm"
        variant="plain"
        color="neutral"
        aria-label={`Delete ${item.title}`}
        onClick={onDelete}
        sx={{ ...studioFocusSx, position: 'absolute', right: '0.5rem', bottom: '0.75rem' }}
        data-testid={`studio-productions-delete-btn-${item.id}`}
      >
        <TrashIcon />
      </IconButton>
    </Box>
  );
}
