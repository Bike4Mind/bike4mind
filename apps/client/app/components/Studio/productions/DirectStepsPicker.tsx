import { Checkbox, FormHelperText, Stack, Typography } from '@mui/joy';
import { directorStepOn, type DirectorOptionalStep, type DirectorSteps } from '@bike4mind/common';
import { formatCredits } from '@client/app/utils/formatUsd';
import type { DirectShotPlan } from './directEstimate';
import { useDirectEstimate } from './useDirectEstimate';

type DirectStep = { key: DirectorOptionalStep | 'storyboard' | 'images' | 'timeline'; label: string; detail: string };

// In the order Direct runs them; the three that are not DirectorOptionalStep always run.
export const DIRECT_STEPS: readonly DirectStep[] = [
  { key: 'storyboard', label: 'Storyboard', detail: 'Shots with image prompts, lengths and lines' },
  { key: 'images', label: 'Images', detail: 'A key frame for every shot' },
  { key: 'clips', label: 'Animated clips', detail: 'Each key frame animated into a video clip' },
  { key: 'voiceover', label: 'Voiceover', detail: "Each shot's line spoken over it" },
  { key: 'music', label: 'Music', detail: 'An instrumental bed for the whole cut' },
  { key: 'soundEffects', label: 'Sound effects', detail: 'A short effect at the start of a shot' },
  { key: 'captions', label: 'Captions', detail: 'The lines as on-screen captions' },
  { key: 'timeline', label: 'Timeline', detail: 'Everything placed on the timeline, ready to preview' },
];

const isOptional = (key: DirectStep['key']): key is DirectorOptionalStep =>
  key !== 'storyboard' && key !== 'images' && key !== 'timeline';

type DirectStepsPickerProps = {
  steps: DirectorSteps;
  onChange: (steps: DirectorSteps) => void;
  plan: DirectShotPlan;
  disabled?: boolean;
};

const DirectStepsPicker = ({ steps, onChange, plan, disabled }: DirectStepsPickerProps) => {
  const { estimate, unavailable } = useDirectEstimate(plan, steps);
  return (
    <Stack spacing={1} data-testid="production-direct-steps">
      <Typography level="title-sm">Steps</Typography>
      {DIRECT_STEPS.map(({ key, label, detail }) => {
        const optional = isOptional(key);
        const missing = optional && unavailable.has(key);
        return (
          <Stack key={key} spacing={0}>
            <Checkbox
              size="sm"
              label={label}
              checked={optional ? !missing && directorStepOn(steps, key) : true}
              disabled={disabled || !optional || missing}
              onChange={event => optional && onChange({ ...steps, [key]: event.target.checked })}
              slotProps={{ input: { 'data-testid': `production-direct-step-${key}-checkbox` } }}
            />
            <FormHelperText sx={{ ml: 3.5, mt: 0 }}>
              {missing ? 'Not available on your account' : optional ? detail : `${detail} (always runs)`}
            </FormHelperText>
          </Stack>
        );
      })}
      <Typography level="body-sm" data-testid="production-direct-estimate">
        {estimate === null
          ? 'Cost estimate unavailable'
          : `Estimated cost: about ${formatCredits(estimate.credits)} credits` +
            (estimate.partial ? ' (some steps could not be priced)' : '')}
      </Typography>
      <Typography level="body-xs">
        {`Based on about ${plan.shots} shots; the final cost depends on the storyboard and any retries.`}
      </Typography>
    </Stack>
  );
};

export default DirectStepsPicker;
