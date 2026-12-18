import { Box, Button, FormControl, FormHelperText, FormLabel, IconButton, Input, Stack, Typography } from '@mui/joy';
import AddIcon from '@mui/icons-material/Add';
import DeleteIcon from '@mui/icons-material/Delete';
import {
  EMAIL_COMPUTED_VARIABLE_MAX_OFFSET_HOURS,
  EMAIL_VARIABLE_KEY_PATTERN,
  EMAIL_VARIABLE_MAX_VALUE_LENGTH,
  RESERVED_EMAIL_VARIABLE_KEYS,
  type EmailComputedVariable,
} from '@bike4mind/common';

export interface JobVariableRow {
  key: string;
  value: string;
}

/** The single offer-ends rule the editor offers; hours stays a string while it is being typed. */
export interface OfferEndsRow {
  key: string;
  hours: string;
}

export interface JobVariablesValue {
  rows: JobVariableRow[];
  offerEnds: OfferEndsRow | null;
  /** Computed rules past the one the editor shows (the API allows more); saved back unchanged. */
  otherComputed?: EmailComputedVariable[];
}

const isBlank = (row: JobVariableRow) => !row.key.trim() && !row.value;

function keyError(key: string, takenKeys: string[]): string | null {
  if (!key) return 'Key is required';
  if (!EMAIL_VARIABLE_KEY_PATTERN.test(key)) return 'Use a letter, then letters, digits or underscores (at most 64)';
  if (RESERVED_EMAIL_VARIABLE_KEYS.includes(key)) return 'This name is filled in for each recipient';
  if (takenKeys.includes(key)) return 'Key is already used';
  return null;
}

function hoursError(hours: string): string | null {
  const n = Number(hours);
  if (!/^\d+$/.test(hours) || n < 1 || n > EMAIL_COMPUTED_VARIABLE_MAX_OFFSET_HOURS) {
    return `Whole hours from 1 to ${EMAIL_COMPUTED_VARIABLE_MAX_OFFSET_HOURS}`;
  }
  return null;
}

/** Per-row key errors (blank rows are dropped on save, so they carry none) and the offer-ends errors. */
export function jobVariablesErrors(value: JobVariablesValue) {
  const rowKeys = value.rows.map(r => r.key.trim());
  const otherKeys = (value.otherComputed ?? []).map(rule => rule.key);
  const rows = value.rows.map((row, i) =>
    isBlank(row) ? null : keyError(rowKeys[i], [...otherKeys, ...rowKeys.slice(0, i)])
  );
  const offerKey = value.offerEnds ? keyError(value.offerEnds.key.trim(), [...rowKeys, ...otherKeys]) : null;
  const offerHours = value.offerEnds ? hoursError(value.offerEnds.hours.trim()) : null;
  return { rows, offerKey, offerHours, any: rows.some(Boolean) || Boolean(offerKey || offerHours) };
}

export function jobVariablesFromJob(job: {
  variables?: Record<string, string>;
  computedVariables?: EmailComputedVariable[];
}): JobVariablesValue {
  const offer = job.computedVariables?.find(rule => rule.kind === 'offerEndsAt');
  return {
    rows: Object.entries(job.variables ?? {}).map(([key, value]) => ({ key, value })),
    offerEnds: offer ? { key: offer.key, hours: String(offer.offsetHours) } : null,
    otherComputed: job.computedVariables?.filter(rule => rule !== offer) ?? [],
  };
}

export function jobVariablesToPayload(value: JobVariablesValue): {
  variables: Record<string, string>;
  computedVariables: EmailComputedVariable[];
} {
  const variables: Record<string, string> = {};
  for (const row of value.rows) {
    if (!isBlank(row)) variables[row.key.trim()] = row.value;
  }
  const computedVariables: EmailComputedVariable[] = value.offerEnds
    ? [{ key: value.offerEnds.key.trim(), kind: 'offerEndsAt', offsetHours: Number(value.offerEnds.hours.trim()) }]
    : [];
  return { variables, computedVariables: [...computedVariables, ...(value.otherComputed ?? [])] };
}

interface EmailJobVariablesEditorProps {
  value: JobVariablesValue;
  onChange: (value: JobVariablesValue) => void;
  disabled?: boolean;
}

export default function EmailJobVariablesEditor({ value, onChange, disabled }: EmailJobVariablesEditorProps) {
  const errors = jobVariablesErrors(value);
  const offer = value.offerEnds;
  const setRow = (index: number, patch: Partial<JobVariableRow>) =>
    onChange({ ...value, rows: value.rows.map((row, i) => (i === index ? { ...row, ...patch } : row)) });

  return (
    <Stack spacing={1.5} data-testid="email-job-variables-editor">
      <FormLabel>Variables</FormLabel>
      <Typography level="body-xs">
        Each key fills {'{{key}}'} in the template. Recipient and system variables of the same name take precedence.
      </Typography>
      {value.rows.map((row, i) => (
        <Stack key={i} direction="row" spacing={1} alignItems="flex-start">
          <FormControl error={Boolean(errors.rows[i])} sx={{ flex: 1 }}>
            <Input
              value={row.key}
              onChange={e => setRow(i, { key: e.target.value })}
              placeholder="promoCode"
              disabled={disabled}
              slotProps={{
                input: { 'data-testid': `email-job-variable-key-${i}`, 'aria-label': `Variable ${i + 1} key` },
              }}
            />
            {errors.rows[i] && (
              <FormHelperText data-testid={`email-job-variable-key-error-${i}`}>{errors.rows[i]}</FormHelperText>
            )}
          </FormControl>
          <Input
            value={row.value}
            onChange={e => setRow(i, { value: e.target.value })}
            placeholder="Value"
            disabled={disabled}
            sx={{ flex: 2 }}
            slotProps={{
              input: {
                'data-testid': `email-job-variable-value-${i}`,
                'aria-label': `Variable ${i + 1} value`,
                maxLength: EMAIL_VARIABLE_MAX_VALUE_LENGTH,
              },
            }}
          />
          <IconButton
            aria-label={`Remove variable ${i + 1}`}
            data-testid={`email-job-variable-remove-btn-${i}`}
            onClick={() => onChange({ ...value, rows: value.rows.filter((_, j) => j !== i) })}
            disabled={disabled}
          >
            <DeleteIcon />
          </IconButton>
        </Stack>
      ))}
      <Box>
        <Button
          size="sm"
          variant="outlined"
          startDecorator={<AddIcon />}
          data-testid="email-job-variable-add-btn"
          onClick={() => onChange({ ...value, rows: [...value.rows, { key: '', value: '' }] })}
          disabled={disabled}
        >
          Add variable
        </Button>
      </Box>

      <FormLabel>Offer end date</FormLabel>
      {offer ? (
        <Stack direction="row" spacing={1} alignItems="flex-start">
          <FormControl error={Boolean(errors.offerKey)} sx={{ flex: 1 }}>
            <Input
              value={offer.key}
              onChange={e => onChange({ ...value, offerEnds: { ...offer, key: e.target.value } })}
              disabled={disabled}
              slotProps={{
                input: { 'data-testid': 'email-job-offer-ends-key', 'aria-label': 'Offer end variable key' },
              }}
            />
            {errors.offerKey && <FormHelperText>{errors.offerKey}</FormHelperText>}
          </FormControl>
          <FormControl error={Boolean(errors.offerHours)} sx={{ flex: 1 }}>
            <Input
              value={offer.hours}
              onChange={e => onChange({ ...value, offerEnds: { ...offer, hours: e.target.value } })}
              endDecorator="hours after send"
              disabled={disabled}
              slotProps={{
                input: {
                  'data-testid': 'email-job-offer-ends-hours',
                  'aria-label': 'Hours after send',
                  inputMode: 'numeric',
                },
              }}
            />
            {errors.offerHours && <FormHelperText>{errors.offerHours}</FormHelperText>}
          </FormControl>
          <IconButton
            aria-label="Remove offer end date"
            data-testid="email-job-offer-ends-remove-btn"
            onClick={() => onChange({ ...value, offerEnds: null })}
            disabled={disabled}
          >
            <DeleteIcon />
          </IconButton>
        </Stack>
      ) : (
        <Box>
          <Button
            size="sm"
            variant="outlined"
            startDecorator={<AddIcon />}
            data-testid="email-job-offer-ends-add-btn"
            onClick={() => onChange({ ...value, offerEnds: { key: 'offerEndsAt', hours: '48' } })}
            disabled={disabled}
          >
            Add offer end date
          </Button>
        </Box>
      )}
      <Typography level="body-xs">
        Shown as a UTC date and time, counted from when the send starts (from now in a preview).
      </Typography>
    </Stack>
  );
}
