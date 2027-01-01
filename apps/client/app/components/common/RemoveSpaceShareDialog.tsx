import {
  Button,
  DialogActions,
  DialogContent,
  DialogTitle,
  Modal,
  ModalClose,
  ModalDialog,
  Typography,
} from '@mui/joy';
import WarningIcon from '@mui/icons-material/Warning';

interface Props {
  open: boolean;
  /** Undefined for a Space the caller is not in, whose name is not known. */
  spaceName?: string;
  itemNoun: 'notebook' | 'agent';
  pending: boolean;
  onConfirm: () => void;
  onClose: () => void;
}

/** Confirms removing a notebook's or agent's share with a Space. */
export default function RemoveSpaceShareDialog({ open, spaceName, itemNoun, pending, onConfirm, onClose }: Props) {
  return (
    // Without onClose, Joy still stops Escape here, so a surrounding modal stays open too.
    <Modal open={open} onClose={pending ? undefined : onClose}>
      <ModalDialog data-testid="space-share-remove-modal" sx={{ width: { xs: '95%', sm: '26rem' } }}>
        <ModalClose disabled={pending} data-testid="space-share-remove-close" />
        <DialogTitle>
          <WarningIcon />
          Remove access
        </DialogTitle>
        <DialogContent>
          <Typography level="body-sm" data-testid="space-share-remove-summary" sx={{ overflowWrap: 'anywhere' }}>
            Every member of {spaceName ?? 'that Space'} loses access to this {itemNoun}, unless they also have it
            another way.
          </Typography>
        </DialogContent>
        <DialogActions>
          <Button color="danger" loading={pending} onClick={onConfirm} data-testid="space-share-remove-confirm-btn">
            Remove access
          </Button>
          <Button
            variant="outlined"
            color="neutral"
            disabled={pending}
            onClick={onClose}
            data-testid="space-share-remove-cancel-btn"
          >
            Cancel
          </Button>
        </DialogActions>
      </ModalDialog>
    </Modal>
  );
}
