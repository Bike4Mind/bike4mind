import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { Box, Skeleton, Stack, Typography } from '@mui/joy';
import { MAP_EMPTY_FILL, MAP_SCALE_STEPS, mapStepFill } from './mapScale';
import type { WorldMapProps } from './WorldMap';

const WorldMap = lazy(() => import('./WorldMap'));

/** Width / height of the map's viewBox, so the placeholder holds the same space. */
const MAP_ASPECT = '960 / 470';

/** Mounts once the box first scrolls near the viewport, so the map's code loads only when it is seen. */
function useInView<T extends Element>() {
  const ref = useRef<T>(null);
  // Without IntersectionObserver (older browsers, jsdom) the map just mounts.
  const [inView, setInView] = useState(() => typeof IntersectionObserver === 'undefined');
  useEffect(() => {
    if (inView) return;
    const node = ref.current;
    if (!node) return;
    const observer = new IntersectionObserver(
      entries => {
        if (entries.some(entry => entry.isIntersecting)) setInView(true);
      },
      { rootMargin: '200px' }
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [inView]);
  return { ref, inView };
}

function MapLegend({ testId }: { testId: string }) {
  return (
    <Stack direction="row" alignItems="center" gap={0.75} data-testid={`${testId}-legend`}>
      <Typography level="body-xs" sx={{ color: 'admin.inkMuted' }}>
        None
      </Typography>
      <Box sx={{ width: 14, height: 10, borderRadius: '2px', bgcolor: MAP_EMPTY_FILL }} />
      <Typography level="body-xs" sx={{ color: 'admin.inkMuted', ml: 1 }}>
        Fewer
      </Typography>
      {MAP_SCALE_STEPS.map(step => (
        <Box key={step} sx={{ width: 14, height: 10, borderRadius: '2px', bgcolor: mapStepFill(step) }} />
      ))}
      <Typography level="body-xs" sx={{ color: 'admin.inkMuted' }}>
        More
      </Typography>
    </Stack>
  );
}

/** The lazy world map with its legend; shared by the Analytics section and the Dashboard card. */
export function CountryMap(props: WorldMapProps) {
  const { ref, inView } = useInView<HTMLDivElement>();
  const placeholder = (
    <Skeleton variant="rectangular" sx={{ width: '100%', aspectRatio: MAP_ASPECT, height: 'auto' }} />
  );
  return (
    <Stack gap={1}>
      <Box ref={ref} sx={{ width: '100%', aspectRatio: MAP_ASPECT, minWidth: 0 }}>
        {inView ? <Suspense fallback={placeholder}>{<WorldMap {...props} />}</Suspense> : placeholder}
      </Box>
      <MapLegend testId={props.testId} />
    </Stack>
  );
}
