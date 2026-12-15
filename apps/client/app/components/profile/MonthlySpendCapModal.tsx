import React from 'react';
import {
  Button,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControl,
  FormHelperText,
  FormLabel,
  Input,
  Modal,
  ModalDialog,
  Typography,
} from '@mui/joy';
import { MONTHLY_SPEND_CAP_MAX_CREDITS } from '@bike4mind/common';

const formatCredits = (credits: number): string => Math.round(credits).toLocaleString();

/** "120 / 500 credits this month", or the spend alone when there is no cap. */
export const formatMonthlySpend = (spentCredits: number, cap: number | null | undefined): string =>
  cap === null || cap === undefined
    ? `${formatCredits(spentCredits)} credits this month`
    : `${formatCredits(spentCredits)} / ${formatCredits(cap)} credits this month`;

/** A cap field's value: a whole number of credits, null for an empty field, or 'invalid'. */
export const parseMonthlySpendCap = (raw: string): number | null | 'invalid' => {
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  if (!/^\d+$/.test(trimmed)) return 'invalid';
  const value = Number(trimmed);
  return value > 0 && value <= MONTHLY_SPEND_CAP_MAX_CREDITS ? value : 'invalid';
};

type MonthlySpendCapModalProps = {
  open: boolean;
  onClose: () => void;
  /** What the cap applies to, e.g. an MCP key's or a connected app's name. */
  subjectName: string;
  currentCap: number | null;
  spentCredits: number;
  saving: boolean;
  onSave: (monthlySpendCap: number | null) => void;
};

type MonthlySpendCapFormProps = Omit<MonthlySpendCapModalProps, 'open'>;

// Mounted only while the modal is open (Joy's Modal unmounts closed children), so each open starts from the saved cap.
const MonthlySpendCapForm: React.FC<MonthlySpendCapFormProps> = ({
  onClose,
  subjectName,
  currentCap,
  spentCredits,
  saving,
  onSave,
}) => {
  const [draft, setDraft] = React.useState(currentCap === null ? '' : String(currentCap));
  const parsed = parseMonthlySpendCap(draft);
  const invalid = parsed === 'invalid';

  return (
    <>
      <DialogTitle>Monthly spend cap</DialogTitle>
      <DialogContent>
        <Typography level="body-sm" sx={{ mb: 1.5 }}>
          Requests from <strong>{subjectName}</strong> are refused once it has spent this many credits in the current
          calendar month (UTC). Leave the field empty for no cap.
        </Typography>
        <Typography level="body-xs" sx={{ mb: 1.5 }} data-testid="monthly-spend-cap-spent">
          Spent so far: {formatMonthlySpend(spentCredits, currentCap)}
        </Typography>
        <FormControl error={invalid}>
          <FormLabel>Credits per month</FormLabel>
          <Input
            autoFocus
            type="number"
            placeholder="No cap"
            value={draft}
            onChange={event => setDraft(event.target.value)}
            slotProps={{ input: { min: 1, step: 1, 'data-testid': 'monthly-spend-cap-input' } }}
          />
          {invalid && <FormHelperText>Enter a whole number of credits greater than 0.</FormHelperText>}
        </FormControl>
      </DialogContent>
      <DialogActions>
        <Button
          onClick={() => {
            if (!invalid) onSave(parsed);
          }}
          disabled={invalid}
          loading={saving}
          data-testid="monthly-spend-cap-save-btn"
        >
          Save
        </Button>
        <Button variant="plain" color="neutral" onClick={onClose} data-testid="monthly-spend-cap-cancel-btn">
          Cancel
        </Button>
      </DialogActions>
    </>
  );
};

/**
 * Sets or clears the monthly credit cap on an MCP key or an OAuth-connected app. An empty field means no cap.
 * Enforced server-side before work starts (b4m-core/services billing/keyMonthlySpendCap.ts).
 */
const MonthlySpendCapModal: React.FC<MonthlySpendCapModalProps> = ({ open, ...formProps }) => (
  <Modal open={open} onClose={formProps.onClose}>
    <ModalDialog size="sm" data-testid="monthly-spend-cap-modal">
      <MonthlySpendCapForm {...formProps} />
    </ModalDialog>
  </Modal>
);

export default MonthlySpendCapModal;
