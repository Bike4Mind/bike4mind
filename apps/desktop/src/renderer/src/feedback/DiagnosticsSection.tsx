import { useId, useState } from 'react';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import Checkbox from '@mui/joy/Checkbox';
import Typography from '@mui/joy/Typography';
import type { FeedbackDiagnosticEntry } from '@bike4mind/common';
import { DisclosureIcon } from '../chat/icons';
import { diagnosticLines } from './diagnosticLines';

/** The feedback dialog's diagnostics choice, with the exact entries main will post behind a disclosure. */
export function DiagnosticsSection({
  included,
  onIncludedChange,
  entries,
  hasReportedError,
}: {
  included: boolean;
  onIncludedChange: (included: boolean) => void;
  /** Main's list; empty until it answers. */
  entries: readonly FeedbackDiagnosticEntry[];
  hasReportedError: boolean;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();

  return (
    <Box sx={{ mt: 2 }} data-testid="send-feedback-diagnostics">
      <Checkbox
        size="sm"
        label="Include diagnostics"
        checked={included}
        onChange={event => onIncludedChange(event.target.checked)}
        slotProps={{
          input: { 'data-testid': 'send-feedback-diagnostics-checkbox', 'aria-describedby': `${id}-summary` },
        }}
      />
      {included && hasReportedError && (
        <Typography level="body-xs" sx={{ mt: 0.5 }} data-testid="send-feedback-prefill-note">
          Added from the error you clicked.
        </Typography>
      )}
      <Typography
        id={`${id}-summary`}
        level="body-xs"
        textColor="text.tertiary"
        sx={{ mt: 0.5 }}
        data-testid={included ? 'send-feedback-diagnostics-summary' : 'send-feedback-diagnostics-off'}
      >
        {included
          ? "App version, OS, the chat's model and recent errors. Never your messages, files, keys or environment."
          : 'Nothing but your message will be sent.'}
      </Typography>
      {included && (
        <>
          <Button
            variant="plain"
            color="neutral"
            size="sm"
            startDecorator={<DisclosureIcon open={open} />}
            aria-expanded={open}
            aria-controls={`${id}-list`}
            onClick={() => setOpen(current => !current)}
            sx={{ mt: 0.5, ml: -1, px: 1 }}
            data-testid="send-feedback-diagnostics-toggle"
          >
            {open ? "Hide what's sent" : "Show what's sent"}
          </Button>
          {open && (
            <Box
              id={`${id}-list`}
              role="region"
              aria-label="Diagnostics that will be sent"
              sx={{
                mt: 0.5,
                p: 1,
                maxHeight: '12rem',
                overflowY: 'auto',
                border: '1px solid',
                borderColor: 'divider',
                borderRadius: 'sm',
                bgcolor: 'background.level1',
              }}
              data-testid="send-feedback-diagnostics-list"
            >
              {diagnosticLines(entries, hasReportedError).map((line, index) => (
                <Typography
                  key={index}
                  level="body-xs"
                  textColor="text.secondary"
                  sx={{ fontFamily: 'code', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}
                  data-testid="send-feedback-diagnostics-line"
                >
                  {line}
                </Typography>
              ))}
            </Box>
          )}
        </>
      )}
    </Box>
  );
}
