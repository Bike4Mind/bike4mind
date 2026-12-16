import Button from '@mui/joy/Button';
import DialogActions from '@mui/joy/DialogActions';
import DialogContent from '@mui/joy/DialogContent';
import DialogTitle from '@mui/joy/DialogTitle';
import Modal from '@mui/joy/Modal';
import ModalDialog from '@mui/joy/ModalDialog';

/**
 * The bulk counterpart of DeleteSessionDialog. Worktrees are kept: offering their cleanup would
 * take one inspection per session, which that dialog does for a single one.
 */
export function BulkDeleteDialog({
  count,
  onConfirm,
  onClose,
}: {
  count: number;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const noun = count === 1 ? 'conversation' : `${count} conversations`;
  return (
    <Modal open onClose={onClose}>
      <ModalDialog data-testid="bulk-delete-dialog" sx={{ maxWidth: 520 }}>
        <DialogTitle>{`Delete ${noun}?`}</DialogTitle>
        <DialogContent data-testid="bulk-delete-message">
          {count === 1
            ? 'This permanently deletes the conversation. Its worktree and branch are kept.'
            : `This permanently deletes ${noun}. Their worktrees and branches are kept.`}
        </DialogContent>
        <DialogActions>
          <Button color="danger" onClick={onConfirm} data-testid="bulk-delete-confirm-btn">
            {`Delete ${noun}`}
          </Button>
          <Button variant="outlined" color="neutral" onClick={onClose} data-testid="bulk-delete-cancel-btn">
            Cancel
          </Button>
        </DialogActions>
      </ModalDialog>
    </Modal>
  );
}
