import { Alert, Checkbox, Stack, Typography } from '@mui/joy';
import { getErrorMessage } from '@client/app/utils/error';
import { isStepUpCancelled } from '@client/app/utils/stepUpInterceptor';
import { getTextWarnings, isStaleVersion, type TextWarning } from '@client/app/hooks/data/statusPage';

export const STALE_MESSAGE =
  'This changed since you opened it. The latest version is now loaded: check it and try again.';

/** The message a failed status write shows in its dialog, or null when the admin cancelled verification. */
export function statusWriteErrorMessage(error: unknown): string | null {
  if (!error || isStepUpCancelled(error)) return null;
  if (isStaleVersion(error)) return STALE_MESSAGE;
  return getErrorMessage(error);
}

export type WriteFailure = { warnings: TextWarning[] } | { error: unknown } | null;

/** Splits a failed write into text-policy warnings the author can acknowledge, or an error to show. */
export function classifyWriteFailure(error: unknown): WriteFailure {
  if (isStepUpCancelled(error)) return null;
  const warnings = getTextWarnings(error);
  return warnings ? { warnings } : { error };
}

export function WriteErrorAlert({ error, testId }: { error: unknown; testId: string }) {
  const message = statusWriteErrorMessage(error);
  if (!message) return null;
  return (
    <Alert color="danger" data-testid={testId}>
      {message}
    </Alert>
  );
}

export function TextWarningsAlert({
  warnings,
  acknowledged,
  onAcknowledge,
  testId,
}: {
  warnings: readonly TextWarning[];
  acknowledged: boolean;
  onAcknowledge: (value: boolean) => void;
  testId: string;
}) {
  return (
    <Alert color="warning" data-testid={testId}>
      <Stack gap={1}>
        <Typography level="body-sm">This text may not suit a public page:</Typography>
        <Stack component="ul" sx={{ m: 0, pl: 2.5 }}>
          {warnings.map(warning => (
            <Typography component="li" level="body-sm" key={warning.code}>
              {warning.message}
            </Typography>
          ))}
        </Stack>
        <Checkbox
          size="sm"
          checked={acknowledged}
          onChange={event => onAcknowledge(event.target.checked)}
          label="I have checked it; publish it as written"
          slotProps={{ input: { 'data-testid': `${testId}-ack` } }}
        />
      </Stack>
    </Alert>
  );
}
