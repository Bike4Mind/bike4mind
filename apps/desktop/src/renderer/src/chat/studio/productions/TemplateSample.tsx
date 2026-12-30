import { useEffect, useRef, useState } from 'react';
import Box from '@mui/joy/Box';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import type { ProductionTemplateId } from '@shared/productionTemplates';
import { studioColor, studioMicroLabelSx, studioRadius } from '../design/studioTokens';
import { templateSample } from './templateSamples';

const frameSx = { display: 'block', width: '100%', aspectRatio: '16 / 9', objectFit: 'cover' } as const;

/** The card's picture: the poster, with the sample playing silently while the card is hovered or focused. */
export function TemplateSampleThumb({ templateId, playing }: { templateId: ProductionTemplateId; playing: boolean }) {
  const { video, poster } = templateSample(templateId);
  const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  return (
    <Box
      aria-hidden
      sx={{ ...frameSx, bgcolor: studioColor('sunken'), borderRadius: studioRadius('sm'), overflow: 'hidden' }}
    >
      {playing && video && !still ? (
        <Box component="video" src={video} poster={poster} muted loop autoPlay playsInline sx={frameSx} />
      ) : (
        poster && <Box component="img" src={poster} alt="" sx={frameSx} />
      )}
    </Box>
  );
}

/** The sample with sound and controls. Nothing is fetched until it is played. */
export function TemplateSampleVideo({
  templateId,
  autoPlay = false,
}: {
  templateId: ProductionTemplateId;
  autoPlay?: boolean;
}) {
  const { video, poster } = templateSample(templateId);
  const [player, setPlayer] = useState<HTMLVideoElement | null>(null);
  const seen = useRef(false);
  useEffect(() => {
    if (!player) return;
    // A Studio tab switch can hide the page without unmounting it.
    const observer =
      typeof IntersectionObserver === 'undefined'
        ? null
        : new IntersectionObserver(([entry]) => {
            if (seen.current && !entry.isIntersecting && !player.paused) player.pause();
            seen.current = entry.isIntersecting;
          });
    observer?.observe(player);
    return () => {
      observer?.disconnect();
      player.pause();
    };
  }, [player]);
  if (!video) return null;
  return (
    <Stack spacing={0.75} sx={{ width: '100%', maxWidth: '40rem', alignSelf: 'center' }}>
      <Typography sx={studioMicroLabelSx}>Sample</Typography>
      <Box
        component="video"
        ref={setPlayer}
        src={video}
        poster={poster}
        controls
        autoPlay={autoPlay}
        preload="none"
        aria-label="Sample video"
        sx={{ ...frameSx, borderRadius: studioRadius('sm') }}
        data-testid="template-sample-video"
      />
    </Stack>
  );
}
