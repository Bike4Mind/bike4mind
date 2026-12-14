import React from 'react';
import { Box, Chip, Typography, type ChipProps } from '@mui/joy';

export type FacetGroupProps = {
  label: string;
  /** False keeps the chips on one line, for a parent that scrolls horizontally. */
  wrap?: boolean;
  'data-testid'?: string;
  children: React.ReactNode;
};

/** A labelled cluster of facet chips; the muted label lets one run of chips read as separate questions.
 *  Shared by the Live Artifacts tab and the /artifacts library. */
export function FacetGroup({ label, wrap = true, 'data-testid': testId, children }: FacetGroupProps) {
  return (
    <Box
      role="group"
      aria-label={label}
      data-testid={testId}
      sx={{
        display: 'flex',
        gap: 0.5,
        alignItems: 'center',
        ...(wrap ? { flexWrap: 'wrap' } : { flexWrap: 'nowrap', flexShrink: 0 }),
      }}
    >
      <Typography
        level="body-xs"
        sx={{ textTransform: 'uppercase', letterSpacing: '0.06em', fontSize: 10, fontWeight: 600, mr: 0.25 }}
        textColor="text.tertiary"
      >
        {label}
      </Typography>
      {children}
    </Box>
  );
}

export type FacetChipProps = Omit<ChipProps, 'variant' | 'color' | 'onClick'> & {
  selected: boolean;
  onToggle: () => void;
  'data-testid'?: string;
};

/** One facet chip: solid primary when active, outlined neutral when idle (the Live Artifacts tab's styling). */
export function FacetChip({ selected, onToggle, 'data-testid': testId, children, ...rest }: FacetChipProps) {
  return (
    <Chip
      size="sm"
      {...rest}
      variant={selected ? 'solid' : 'outlined'}
      color={selected ? 'primary' : 'neutral'}
      onClick={onToggle}
      slotProps={{ action: { 'aria-pressed': selected, 'data-testid': testId } as Record<string, unknown> }}
    >
      {children}
    </Chip>
  );
}

export default FacetGroup;
