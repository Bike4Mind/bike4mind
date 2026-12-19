import Alert from '@mui/joy/Alert';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import type { BobFailure } from '@shared/bob';
import { BOB_RADIUS, BOB_TYPE } from './bobStyles';

const names = (errorField: string, field: string) => errorField === field || errorField.startsWith(`${field}[`);

export function fieldErrorOf(failure: BobFailure | null, field: string): string | undefined {
  return failure?.fieldErrors?.find(entry => names(entry.field, field))?.message;
}

/** Bob's refusal in its own words, with any field problem the form has no place for. */
export function FailureAlert({
  failure,
  fields,
  testId,
}: {
  failure: BobFailure | null;
  fields: readonly string[];
  testId: string;
}) {
  if (!failure) return null;
  const others = (failure.fieldErrors ?? []).filter(entry => !fields.some(field => names(entry.field, field)));
  const tone = failure.kind === 'refused' ? 'var(--bob-warn)' : 'var(--bob-error)';
  const border = `color-mix(in srgb, ${tone} 45%, transparent)`;
  const fill = `color-mix(in srgb, ${tone} 14%, transparent)`;
  return (
    <Alert
      variant="plain"
      data-testid={testId}
      sx={{
        ...BOB_TYPE.body,
        color: 'var(--bob-ink)',
        bgcolor: 'var(--bob-panel)',
        backgroundImage: `linear-gradient(${fill}, ${fill})`,
        border: `1px solid ${border}`,
        borderRadius: BOB_RADIUS.lg,
      }}
    >
      <Stack spacing={0.25}>
        <Typography level="body-sm" textColor="inherit">
          {failure.error}
        </Typography>
        {others.map(entry => (
          <Typography key={entry.field} level="body-xs" textColor="inherit">
            {`${entry.field}: ${entry.message}`}
          </Typography>
        ))}
      </Stack>
    </Alert>
  );
}
