import React, { useEffect, useId, useRef } from 'react';
import { Chip, FormControl, FormHelperText, FormLabel, Stack, Textarea } from '@mui/joy';
import { adminFocusScope } from './adminStyles';
import {
  adminReasonHint,
  type AdminReasonDraft,
  composeAdminReason,
  isAdminReasonComplete,
  maxAdminReasonNoteLength,
} from './adminReason';

type ReasonPickerProps = {
  presets: readonly string[];
  value: AdminReasonDraft;
  onChange: (value: AdminReasonDraft) => void;
  /** Lands on the note textarea; preset chips get `<id>-preset-<index>`. */
  'data-testid': string;
  label?: string;
  autoFocus?: boolean;
  /** Rows the note grows to before it scrolls; raise it for a long prefilled reason. */
  maxRows?: number;
  /**
   * False while the endpoint behind this action has no reason field: the helper then says the
   * reason is not stored instead of promising an audit entry.
   */
  audited?: boolean;
  /** See isAdminReasonComplete; ActionDialog passes its `reasonMinLength` through. */
  minLength?: number;
  /** Replaces the default placeholder until a preset is picked. */
  placeholder?: string;
  /** Replaces the helper text while the reason is incomplete. */
  incompleteHint?: string;
  disabled?: boolean;
};

export const UNSTORED_REASON_NOTE = 'Not stored yet: the audit entry for this action has no reason field.';

/**
 * Required audit reason: preset chips plus a free-text note. Submit `composeAdminReason(value)` and
 * gate the commit on `isAdminReasonComplete(value)` so the UI enforces the server's rule.
 */
export const ReasonPicker: React.FC<ReasonPickerProps> = ({
  presets,
  value,
  onChange,
  'data-testid': testId,
  label = 'Reason',
  autoFocus,
  maxRows = 4,
  audited = true,
  minLength,
  placeholder,
  incompleteHint,
  disabled = false,
}) => {
  const labelId = useId();
  const noteRef = useRef<HTMLTextAreaElement>(null);
  // Not the native autoFocus: Strict Mode replays effects on mount, and a dialog's focus trap then takes focus back.
  useEffect(() => {
    if (autoFocus) noteRef.current?.focus();
  }, [autoFocus]);
  const composed = composeAdminReason(value);
  const complete = isAdminReasonComplete(value, minLength);
  const hint = adminReasonHint(minLength);
  const showInvalid = value.note.length > 0 && !complete;

  const togglePreset = (preset: string) =>
    !disabled && onChange({ ...value, preset: value.preset === preset ? null : preset });

  return (
    <FormControl required disabled={disabled} error={showInvalid} sx={adminFocusScope}>
      <FormLabel id={labelId}>{label}</FormLabel>
      {presets.length > 0 && (
        <Stack role="group" aria-labelledby={labelId} direction="row" flexWrap="wrap" gap={0.75} sx={{ mb: 1 }}>
          {presets.map((preset, index) => {
            const selected = value.preset === preset;
            return (
              <Chip
                key={preset}
                disabled={disabled}
                size="sm"
                variant={selected ? 'solid' : 'outlined'}
                color={selected ? 'primary' : 'neutral'}
                onClick={() => togglePreset(preset)}
                slotProps={{ action: { 'aria-pressed': selected, 'data-testid': `${testId}-preset-${index}` } }}
              >
                {preset}
              </Chip>
            );
          })}
        </Stack>
      )}
      <Textarea
        disabled={disabled}
        minRows={2}
        maxRows={maxRows}
        placeholder={
          value.preset
            ? 'Add a note (optional)'
            : (placeholder ??
              (audited ? 'Why are you doing this? Recorded in the audit log.' : 'Why are you doing this?'))
        }
        value={value.note}
        onChange={event => onChange({ ...value, note: event.target.value })}
        slotProps={{
          textarea: {
            ref: noteRef,
            maxLength: maxAdminReasonNoteLength(value.preset),
            'aria-label': value.preset ? `${label} note` : label,
            'data-testid': testId,
          },
        }}
      />
      <FormHelperText data-testid={`${testId}-helper`}>
        {!complete && incompleteHint
          ? incompleteHint
          : !audited
            ? complete
              ? UNSTORED_REASON_NOTE
              : `${hint} ${UNSTORED_REASON_NOTE}`
            : complete
              ? `Recorded in the audit log as "${composed}".`
              : `${hint} Recorded in the audit log.`}
      </FormHelperText>
    </FormControl>
  );
};
