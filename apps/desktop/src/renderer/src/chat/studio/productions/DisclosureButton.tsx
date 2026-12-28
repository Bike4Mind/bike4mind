import type { ReactNode } from 'react';
import Button from '@mui/joy/Button';
import Typography from '@mui/joy/Typography';
import { ChevronIcon } from '../../icons';
import { studioColor } from '../design/studioTokens';

/** A collapsed form section's header: chevron, title and a summary of what is inside. */
export function DisclosureButton({
  title,
  summary,
  open,
  controls,
  onToggle,
  testId,
  summaryTestId,
}: {
  title: string;
  summary: ReactNode;
  open: boolean;
  /** Id of the content, present only while open. */
  controls: string;
  onToggle: () => void;
  testId: string;
  summaryTestId: string;
}) {
  return (
    <Button
      type="button"
      variant="plain"
      color="neutral"
      size="sm"
      aria-expanded={open}
      aria-controls={open ? controls : undefined}
      onClick={onToggle}
      startDecorator={<ChevronIcon open={open} />}
      sx={{ justifyContent: 'flex-start', textAlign: 'left', mx: -0.5, px: 0.5 }}
      data-testid={testId}
    >
      <Typography component="span" level="title-sm" sx={{ flexShrink: 0 }}>
        {title}
      </Typography>
      <Typography
        component="span"
        level="body-xs"
        sx={{ ml: 1, minWidth: 0, color: studioColor('text-muted') }}
        data-testid={summaryTestId}
      >
        {summary}
      </Typography>
    </Button>
  );
}
