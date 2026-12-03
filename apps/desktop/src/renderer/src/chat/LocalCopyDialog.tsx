import { useState } from 'react';
import Alert from '@mui/joy/Alert';
import Button from '@mui/joy/Button';
import DialogActions from '@mui/joy/DialogActions';
import DialogContent from '@mui/joy/DialogContent';
import DialogTitle from '@mui/joy/DialogTitle';
import Modal from '@mui/joy/Modal';
import ModalDialog from '@mui/joy/ModalDialog';
import { localCopyExplanation, type LocalCopyReason } from '@shared/webLinkedChat';

/**
 * Asks before a synced web chat does something only this machine can (an attachment, a skill, a
 * shared folder, a rewind, or anything while offline). Continuing makes a new local conversation
 * with the same history; Cancel leaves everything as it was.
 *
 * `onContinue` resolves to null once the copy is open, or to why it could not be made, which
 * stays in the dialog so the user can retry or cancel.
 */
export function LocalCopyDialog({
  reason,
  explanation,
  onCancel,
  onContinue,
}: {
  reason: LocalCopyReason;
  explanation?: string;
  onCancel: () => void;
  onContinue: () => Promise<string | null>;
}) {
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const continueLocally = async () => {
    setWorking(true);
    setError(null);
    try {
      const refused = await onContinue();
      if (refused) setError(refused);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not make a local copy.');
    } finally {
      setWorking(false);
    }
  };

  return (
    <Modal open onClose={working ? undefined : onCancel}>
      <ModalDialog role="alertdialog" data-testid="local-copy-dialog" sx={{ width: 'min(440px, 90vw)' }}>
        <DialogTitle>Continue as a local copy?</DialogTitle>
        <DialogContent data-testid="local-copy-dialog-explanation">
          {explanation ?? localCopyExplanation(reason)}
        </DialogContent>
        {error && (
          <Alert size="sm" color="danger" variant="soft" data-testid="local-copy-dialog-error">
            {error}
          </Alert>
        )}
        <DialogActions>
          <Button onClick={() => void continueLocally()} loading={working} data-testid="local-copy-dialog-continue-btn">
            Continue as local copy
          </Button>
          <Button
            variant="plain"
            color="neutral"
            onClick={onCancel}
            disabled={working}
            data-testid="local-copy-dialog-cancel-btn"
          >
            Cancel
          </Button>
        </DialogActions>
      </ModalDialog>
    </Modal>
  );
}
