import { useState, type FormEvent } from 'react';
import { styled } from '@mui/system';
import { Button, CircularProgress, Input, Stack, Textarea, Tooltip, Typography } from '@mui/joy';
import { useNavigate } from '@tanstack/react-router';
import {
  STUDIO_COMPOSITION_LIMITS,
  STUDIO_COMPOSITION_TEMPLATE_DEFINITIONS,
  STUDIO_COMPOSITION_TEMPLATES,
  type StudioCompositionTemplate,
} from '@bike4mind/common';
import {
  compositionErrorMessage,
  useCreateStudioComposition,
  useStudioCompositions,
} from '@client/app/hooks/data/studioCompositions';
import { StudioPanel, StudioSectionLabel } from '../design/StudioPanel';
import { studioColor, studioRadius } from '../design/studioTokens';
import { useDirectUnavailableReason, useStartDirect } from './DirectButton';
import ProductionCard from './ProductionCard';
import ShortFilmBriefFields, { initialShortFilmBrief, shortFilmCreateFields } from './ShortFilmBriefFields';

const formatLength = (durationMs: number) =>
  durationMs >= 60_000 ? `${durationMs / 60_000} min` : `${durationMs / 1000}s`;

/** "15s, 16:9 + 9:16 + 1:1": what a template starts with, from the shared template data. */
export const templateSummary = (template: StudioCompositionTemplate) => {
  const { durationMs, aspects } = STUDIO_COMPOSITION_TEMPLATE_DEFINITIONS[template];
  return `${formatLength(durationMs)}, ${aspects.join(' + ')}`;
};

const TemplateGrid = styled('div')({
  display: 'grid',
  gap: '8px',
  gridTemplateColumns: 'repeat(auto-fill, minmax(200px, 1fr))',
});

const TemplateCard = styled('button')({
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'flex-start',
  gap: '4px',
  padding: '12px',
  textAlign: 'left',
  font: 'inherit',
  color: studioColor('text'),
  cursor: 'pointer',
  borderRadius: studioRadius('md'),
  border: `1px solid ${studioColor('border')}`,
  background: studioColor('raised'),
  '&:hover': { background: studioColor('hover') },
  '&[aria-checked="true"]': {
    borderColor: studioColor('accent-border'),
    background: studioColor('accent-soft'),
    color: studioColor('accent-on-soft'),
  },
  '& > strong': { fontWeight: 600, color: 'inherit' },
  '& > span': { fontSize: '12px', color: studioColor('text-secondary') },
});

const CardGrid = styled('ul')({
  listStyle: 'none',
  margin: 0,
  padding: 0,
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 16rem), 1fr))',
  gap: '0.75rem',
});

/** Productions' home: start a production from a template (Ad campaign by default), then open, rename or delete one. */
const ProductionsList = () => {
  const compositions = useStudioCompositions();
  return (
    <Stack spacing={2.5} data-testid="productions-list">
      <CreateProductionForm />
      {compositions.isPending ? (
        <CircularProgress size="sm" data-testid="productions-list-loading" />
      ) : compositions.isError ? (
        <Typography level="body-sm" color="danger" data-testid="productions-list-error">
          {compositionErrorMessage(compositions.error)}
        </Typography>
      ) : compositions.data.length === 0 ? (
        <Typography level="body-sm" data-testid="productions-list-empty">
          No productions yet. Start one above, then add clips from your Library.
        </Typography>
      ) : (
        <Stack spacing={1}>
          <StudioSectionLabel id="productions-list-heading">Your productions</StudioSectionLabel>
          <CardGrid aria-labelledby="productions-list-heading">
            {compositions.data.map(composition => (
              <ProductionCard key={composition.id} composition={composition} />
            ))}
          </CardGrid>
        </Stack>
      )}
    </Stack>
  );
};

const CreateProductionForm = () => {
  const [title, setTitle] = useState('');
  const [template, setTemplate] = useState<StudioCompositionTemplate>('ad_campaign');
  const [shortFilm, setShortFilm] = useState(initialShortFilmBrief);
  const [brief, setBrief] = useState('');
  const [directing, setDirecting] = useState(false);
  const create = useCreateStudioComposition();
  const navigate = useNavigate();
  const startDirect = useStartDirect();
  const directUnavailableReason = useDirectUnavailableReason();

  const isShortFilm = template === 'short_film';
  const canCreate = Boolean(title.trim()) && (!isShortFilm || shortFilm.aspects.length > 0);
  // A short film's premise is its brief.
  const directBrief = (isShortFilm ? shortFilm.premise : brief).trim();
  const canDirect = canCreate && Boolean(directBrief) && directUnavailableReason === undefined;

  const createProduction = (withDirect: boolean) => {
    if (!canCreate || (withDirect && !canDirect)) return;
    const openEditor = (compositionId: string) =>
      void navigate({ to: '/studio/productions/$compositionId', params: { compositionId } });
    if (withDirect) setDirecting(true);
    create.mutate(
      {
        title: title.trim(),
        template,
        ...(isShortFilm ? shortFilmCreateFields(shortFilm) : directBrief ? { brief: { summary: directBrief } } : {}),
      },
      {
        onSuccess: async composition => {
          if (!withDirect) return openEditor(composition.id);
          // The production exists either way; when Direct cannot start, the user lands in its editor instead.
          if (!(await startDirect(composition, directBrief))) openEditor(composition.id);
          setDirecting(false);
        },
        onError: () => setDirecting(false),
      }
    );
  };

  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    createProduction(false);
  };

  return (
    <StudioPanel testId="productions-create">
      <form onSubmit={onSubmit}>
        <Stack spacing={1.5}>
          <StudioSectionLabel>Start from a template</StudioSectionLabel>
          <TemplateGrid role="radiogroup" aria-label="Template" data-testid="productions-create-templates">
            {STUDIO_COMPOSITION_TEMPLATES.map(option => {
              const definition = STUDIO_COMPOSITION_TEMPLATE_DEFINITIONS[option];
              return (
                <TemplateCard
                  key={option}
                  type="button"
                  role="radio"
                  aria-checked={option === template}
                  onClick={() => setTemplate(option)}
                  data-testid={`productions-template-${option}`}
                >
                  <strong>{definition.label}</strong>
                  <span>{definition.description}</span>
                  <span>{templateSummary(option)}</span>
                </TemplateCard>
              );
            })}
          </TemplateGrid>
          {isShortFilm ? (
            <ShortFilmBriefFields value={shortFilm} onChange={setShortFilm} />
          ) : (
            <Stack spacing={0.5}>
              <StudioSectionLabel htmlFor="productions-create-brief">Brief (optional)</StudioSectionLabel>
              <Textarea
                size="sm"
                minRows={2}
                placeholder="Describe your video, and AI can build it for you"
                value={brief}
                onChange={event => setBrief(event.target.value)}
                slotProps={{
                  textarea: {
                    id: 'productions-create-brief',
                    maxLength: STUDIO_COMPOSITION_LIMITS.briefSummaryMaxLength,
                    'data-testid': 'productions-create-brief-input',
                  },
                }}
              />
            </Stack>
          )}
          <Stack direction={{ xs: 'column', md: 'row' }} spacing={1.5} alignItems={{ md: 'flex-end' }}>
            <Stack spacing={0.5} sx={{ flex: 1 }}>
              <StudioSectionLabel htmlFor="productions-create-title">Name</StudioSectionLabel>
              <Input
                size="sm"
                id="productions-create-title"
                placeholder="Spring launch ad"
                value={title}
                onChange={event => setTitle(event.target.value)}
                slotProps={{
                  input: {
                    maxLength: STUDIO_COMPOSITION_LIMITS.titleMaxLength,
                    'data-testid': 'productions-create-title-input',
                  },
                }}
              />
            </Stack>
            <Tooltip
              title={
                directUnavailableReason ||
                (canCreate && !directBrief ? `Add a ${isShortFilm ? 'premise' : 'brief'} for AI to build from` : '')
              }
            >
              <span>
                <Button
                  size="sm"
                  type="button"
                  loading={directing}
                  disabled={!canDirect || (create.isPending && !directing)}
                  onClick={() => createProduction(true)}
                  data-testid="productions-create-direct-btn"
                >
                  Create and direct with AI
                </Button>
              </span>
            </Tooltip>
            <Button
              size="sm"
              type="submit"
              variant="outlined"
              loading={create.isPending && !directing}
              disabled={!canCreate || directing}
              data-testid="productions-create-btn"
            >
              Create empty
            </Button>
          </Stack>
        </Stack>
      </form>
    </StudioPanel>
  );
};

export default ProductionsList;
