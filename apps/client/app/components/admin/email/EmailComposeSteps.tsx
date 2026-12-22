import type { ReactNode } from 'react';
import { Accordion, AccordionDetails, AccordionSummary, Chip, Stack, Typography } from '@mui/joy';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';

export const COMPOSE_STEPS = [
  { id: 'template', title: 'Template' },
  { id: 'content', title: 'Content' },
  { id: 'preview', title: 'Preview' },
  { id: 'audience', title: 'Audience' },
  { id: 'send', title: 'Send' },
] as const;

export type ComposeStepId = (typeof COMPOSE_STEPS)[number]['id'];

interface EmailComposeStepProps {
  id: ComposeStepId;
  /** Status shown beside the title, e.g. a "Test mode" chip. */
  badge?: ReactNode;
  children: ReactNode;
}

/** One numbered section of the campaign compose flow; the number comes from its place in COMPOSE_STEPS. */
export function EmailComposeStep({ id, badge, children }: EmailComposeStepProps) {
  const index = COMPOSE_STEPS.findIndex(step => step.id === id);
  const testId = `email-compose-step-${id}`;

  return (
    <Accordion defaultExpanded data-testid={testId}>
      <AccordionSummary indicator={<ExpandMoreIcon />}>
        <Stack direction="row" spacing={1} alignItems="center">
          <Chip size="sm" variant="solid" color="primary" data-testid={`${testId}-number`}>
            {index + 1}
          </Chip>
          <Typography level="title-lg">{COMPOSE_STEPS[index].title}</Typography>
          {badge}
        </Stack>
      </AccordionSummary>
      <AccordionDetails>{children}</AccordionDetails>
    </Accordion>
  );
}
