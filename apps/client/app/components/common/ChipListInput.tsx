import React, { useCallback, useState } from 'react';
import { Box, Chip, FormControl, FormLabel, IconButton, Input, Typography } from '@mui/joy';
import type { ColorPaletteProp } from '@mui/joy/styles';
import DeleteOutlineIcon from '@mui/icons-material/DeleteOutline';
import { CHIP_DECORATOR_BUTTON_SX } from './chipDecoratorButtonSx';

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
  /** Shown under the input when `normalize` rejects a non-empty entry; cleared on the next keystroke. */
  rejectedMessage?: string;
  /** A note to show when an accepted entry was stored in a changed form, or null for none. */
  adjustedMessage?: (raw: string, entry: string) => string | null;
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
  rejectedMessage,
  adjustedMessage,
}) => {
  const [draft, setDraft] = useState('');
  const [rejected, setRejected] = useState<string[]>([]);
  const [adjusted, setAdjusted] = useState<string[]>([]);

  const addEntries = useCallback(
    (raws: string[]) => {
      const next = [...values];
      const dropped: string[] = [];
      const notes: string[] = [];
      for (const raw of raws) {
        const entry = (normalize ? normalize(raw) : raw.trim())?.trim();
        if (entry && !next.includes(entry)) {
          next.push(entry);
          const note = adjustedMessage?.(raw.trim(), entry);
          if (note) notes.push(note);
        } else if (!entry && raw.trim()) dropped.push(raw.trim());
      }
      setRejected(dropped);
      setAdjusted(notes);
      if (next.length !== values.length) onChange(next);
    },
    [adjustedMessage, normalize, onChange, values]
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
          onChange={e => {
            setDraft(e.target.value);
            setRejected([]);
            setAdjusted([]);
          }}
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
                    sx={CHIP_DECORATOR_BUTTON_SX}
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
      {rejectedMessage && rejected.length > 0 && (
        <Typography level="body-xs" color="danger" sx={{ mt: 0.5 }} data-testid={`${testId}-rejected`}>
          {rejectedMessage} Not added: {rejected.join(', ')}
        </Typography>
      )}
      {adjusted.length > 0 && (
        <Typography level="body-xs" color="warning" sx={{ mt: 0.5 }} data-testid={`${testId}-adjusted`}>
          {adjusted.join(' ')}
        </Typography>
      )}
      {helper && (
        <Typography level="body-xs" sx={{ mt: 0.5, color: 'text.tertiary' }}>
          {helper}
        </Typography>
      )}
    </FormControl>
  );
};
