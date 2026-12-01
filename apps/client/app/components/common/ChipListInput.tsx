import React, { useCallback, useState } from 'react';
import { Box, Chip, FormControl, FormLabel, IconButton, Input, Typography } from '@mui/joy';
import type { ColorPaletteProp } from '@mui/joy/styles';
import DeleteOutlineIcon from '@mui/icons-material/DeleteOutline';

interface ChipListInputProps {
  label?: string;
  /** Accessible name for the input when no visible `label` is rendered. */
  ariaLabel?: string;
  helper?: string;
  placeholder?: string;
  testId: string;
  values: string[];
  onChange: (values: string[]) => void;
  readOnly?: boolean;
  color?: ColorPaletteProp;
  /** Returns the entry to store, or null/empty to drop it. */
  normalize?: (raw: string) => string | null;
}

const PASTE_SEPARATOR = /[,\s]+/;

/** Free-text chip input. Enter, comma, blur and multi-entry paste all add entries. */
export const ChipListInput: React.FC<ChipListInputProps> = ({
  label,
  ariaLabel,
  helper,
  placeholder = 'Type and press Enter',
  testId,
  values,
  onChange,
  readOnly = false,
  color = 'neutral',
  normalize,
}) => {
  const [draft, setDraft] = useState('');

  const addEntries = useCallback(
    (raws: string[]) => {
      const next = [...values];
      for (const raw of raws) {
        const entry = (normalize ? normalize(raw) : raw.trim())?.trim();
        if (entry && !next.includes(entry)) next.push(entry);
      }
      if (next.length !== values.length) onChange(next);
    },
    [normalize, onChange, values]
  );

  const commit = useCallback(() => {
    addEntries([draft]);
    setDraft('');
  }, [addEntries, draft]);

  return (
    <FormControl size="sm">
      {label && <FormLabel sx={{ fontWeight: 400, color: 'text.primary50' }}>{label}</FormLabel>}
      {!readOnly && (
        <Input
          size="sm"
          placeholder={placeholder}
          value={draft}
          onChange={e => setDraft(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter' || e.key === ',') {
              e.preventDefault();
              commit();
            }
          }}
          onPaste={e => {
            const text = e.clipboardData.getData('text');
            if (!PASTE_SEPARATOR.test(text.trim())) return;
            e.preventDefault();
            addEntries(text.split(PASTE_SEPARATOR));
          }}
          onBlur={commit}
          sx={{
            border: '1px solid',
            borderColor: 'border.input',
            backgroundColor: 'background.panel',
            boxShadow: 'none',
          }}
          slotProps={{ input: { 'aria-label': ariaLabel, 'data-testid': `${testId}-input` } }}
        />
      )}
      {values.length > 0 && (
        <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.5, mt: 1 }} data-testid={`${testId}-chips`}>
          {values.map(entry => (
            <Chip
              key={entry}
              size="sm"
              variant="soft"
              color={color}
              endDecorator={
                !readOnly && (
                  <IconButton
                    size="sm"
                    variant="plain"
                    color={color}
                    aria-label={`Remove ${entry}`}
                    onClick={() => onChange(values.filter(value => value !== entry))}
                    data-testid={`${testId}-remove-${entry}`}
                    // Joy's Chip end decorator sets `pointer-events: none`; re-enable it here as
                    // Joy's own ChipDelete does, or a mouse click lands on the Chip instead.
                    sx={{ pointerEvents: 'visible' }}
                  >
                    <DeleteOutlineIcon fontSize="small" />
                  </IconButton>
                )
              }
            >
              {entry}
            </Chip>
          ))}
        </Box>
      )}
      {helper && (
        <Typography level="body-xs" sx={{ mt: 0.5, color: 'text.tertiary' }}>
          {helper}
        </Typography>
      )}
    </FormControl>
  );
};
