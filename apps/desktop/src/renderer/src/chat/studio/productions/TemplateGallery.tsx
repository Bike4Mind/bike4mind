import { useState } from 'react';
import Box from '@mui/joy/Box';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import { PRODUCTION_TEMPLATE_INFO, type ProductionTemplateId } from '@shared/productionTemplates';
import {
  studioColor,
  studioFocusSx,
  studioMicroLabelSx,
  studioPanelSx,
  studioTransitionSx,
} from '../design/studioTokens';
import { offeredLooks } from './LookPicker';
import { TemplateSampleThumb } from './TemplateSample';

function TemplateCard({ id, onPick }: { id: ProductionTemplateId; onPick: (id: ProductionTemplateId) => void }) {
  const info = PRODUCTION_TEMPLATE_INFO[id];
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  return (
    <Box
      component="button"
      type="button"
      onClick={() => onPick(id)}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      sx={{
        ...studioPanelSx,
        ...studioFocusSx,
        ...studioTransitionSx,
        display: 'flex',
        flexDirection: 'column',
        gap: 1,
        p: 1.5,
        textAlign: 'left',
        font: 'inherit',
        color: studioColor('text'),
        cursor: 'pointer',
        '&:hover': { bgcolor: studioColor('hover') },
      }}
      data-testid={`template-card-${id}`}
    >
      <TemplateSampleThumb templateId={id} playing={hovered || focused} />
      <Stack spacing={0.5} sx={{ minWidth: 0 }}>
        <Typography level="title-sm" sx={{ color: studioColor('text-strong') }}>
          {info.name}
        </Typography>
        <Typography level="body-xs" sx={{ color: studioColor('text-secondary') }}>
          {info.description}
        </Typography>
        <Typography level="body-xs" sx={{ color: studioColor('text-muted') }}>
          {Math.round(info.durationMs / 1000)} seconds
        </Typography>
      </Stack>
    </Box>
  );
}

export function TemplateGallery({ onPick }: { onPick: (id: ProductionTemplateId) => void }) {
  const looks = offeredLooks();
  if (looks.length === 0) return null;
  return (
    <Stack spacing={1} data-testid="template-gallery">
      <Typography component="h2" sx={studioMicroLabelSx}>
        Choose a template
      </Typography>
      <Box sx={{ display: 'grid', gap: 1.5, gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 20rem), 1fr))' }}>
        {looks.map(id => (
          <TemplateCard key={id} id={id} onPick={onPick} />
        ))}
      </Box>
    </Stack>
  );
}
