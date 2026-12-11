import Button from '@mui/joy/Button';
import Checkbox from '@mui/joy/Checkbox';
import Input from '@mui/joy/Input';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import {
  STUDIO_COMPOSITION_LIMITS,
  STUDIO_COMPOSITION_TEMPLATE_DEFINITIONS,
  STUDIO_SHORT_FILM_ASPECTS,
  STUDIO_SHORT_FILM_LENGTHS_MS,
  type StudioOutputAspectRatio,
} from '@bike4mind/common';
import type { ProductionCreate } from '@shared/productions';
import { studioColor } from '../design/studioTokens';
import { FieldLabel } from './FieldSaveStatus';
import { AspectLabel, aspectTestId, aspectTooltip } from './outputAspects';

export type ShortFilmBrief = {
  premise: string;
  tone: string;
  durationMs: number;
  aspects: StudioOutputAspectRatio[];
};

const { durationMs: DEFAULT_LENGTH_MS, aspects: DEFAULT_ASPECTS } = STUDIO_COMPOSITION_TEMPLATE_DEFINITIONS.short_film;

export const initialShortFilmBrief = (): ShortFilmBrief => ({
  premise: '',
  tone: '',
  durationMs: DEFAULT_LENGTH_MS,
  aspects: [...DEFAULT_ASPECTS],
});

/** The brief and sizing a short film is created with; empty text fields are left out. */
export const shortFilmCreateFields = ({
  premise,
  tone,
  durationMs,
  aspects,
}: ShortFilmBrief): Pick<ProductionCreate, 'brief' | 'sizing'> => ({
  brief: {
    ...(premise.trim() && { summary: premise.trim() }),
    ...(tone.trim() && { tone: tone.trim() }),
  },
  sizing: { durationMs, aspects },
});

const lengthLabel = (durationMs: number) =>
  durationMs % 60_000 === 0 ? `${durationMs / 60_000} min` : `${durationMs / 1000}s`;

export function ShortFilmBriefFields({
  value,
  disabled,
  onChange,
}: {
  value: ShortFilmBrief;
  disabled: boolean;
  onChange: (next: ShortFilmBrief) => void;
}) {
  // Kept in the shared order, so the outputs do not depend on click order.
  const toggleAspect = (aspect: StudioOutputAspectRatio) =>
    onChange({
      ...value,
      aspects: STUDIO_SHORT_FILM_ASPECTS.filter(option =>
        option === aspect ? !value.aspects.includes(option) : value.aspects.includes(option)
      ),
    });

  return (
    <Stack spacing={1.25} data-testid="studio-productions-short-film-brief">
      <Stack spacing={0.5}>
        <FieldLabel htmlFor="studio-productions-short-film-premise">Premise</FieldLabel>
        <Input
          size="sm"
          value={value.premise}
          disabled={disabled}
          placeholder="A lighthouse keeper finds a message in a bottle addressed to her"
          onChange={event => onChange({ ...value, premise: event.target.value })}
          slotProps={{
            input: {
              id: 'studio-productions-short-film-premise',
              maxLength: STUDIO_COMPOSITION_LIMITS.briefSummaryMaxLength,
              'data-testid': 'studio-productions-short-film-premise-input',
            },
          }}
        />
      </Stack>
      <Stack spacing={0.5}>
        <FieldLabel htmlFor="studio-productions-short-film-tone">Tone</FieldLabel>
        <Input
          size="sm"
          value={value.tone}
          disabled={disabled}
          placeholder="Wistful, quiet, hopeful"
          onChange={event => onChange({ ...value, tone: event.target.value })}
          slotProps={{
            input: {
              id: 'studio-productions-short-film-tone',
              maxLength: STUDIO_COMPOSITION_LIMITS.briefFieldMaxLength,
              'data-testid': 'studio-productions-short-film-tone-input',
            },
          }}
        />
      </Stack>
      <Stack spacing={0.5}>
        <FieldLabel>Length</FieldLabel>
        <Stack direction="row" spacing={0.75} role="group" aria-label="Length">
          {STUDIO_SHORT_FILM_LENGTHS_MS.map(ms => (
            <Button
              key={ms}
              size="sm"
              disabled={disabled}
              variant={value.durationMs === ms ? 'soft' : 'outlined'}
              color={value.durationMs === ms ? 'primary' : 'neutral'}
              aria-pressed={value.durationMs === ms}
              onClick={() => onChange({ ...value, durationMs: ms })}
              data-testid={`studio-productions-short-film-length-${ms / 1000}s`}
            >
              {lengthLabel(ms)}
            </Button>
          ))}
        </Stack>
      </Stack>
      <Stack spacing={0.5}>
        <FieldLabel>Sizes</FieldLabel>
        <Stack direction="row" spacing={1.5} flexWrap="wrap" useFlexGap>
          {STUDIO_SHORT_FILM_ASPECTS.map(aspect => (
            <Checkbox
              key={aspect}
              size="sm"
              label={<AspectLabel ratio={aspect} />}
              title={aspectTooltip(aspect)}
              disabled={disabled}
              checked={value.aspects.includes(aspect)}
              onChange={() => toggleAspect(aspect)}
              data-testid={`studio-productions-short-film-aspect-${aspectTestId(aspect)}-checkbox`}
            />
          ))}
        </Stack>
        {value.aspects.length === 0 && (
          <Typography
            level="body-xs"
            sx={{ color: studioColor('danger') }}
            data-testid="studio-productions-short-film-aspects-error"
          >
            Pick at least one size.
          </Typography>
        )}
      </Stack>
    </Stack>
  );
}
