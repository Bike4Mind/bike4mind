import React, { useEffect, useRef } from 'react';
import { Button, DialogActions, DialogContent, DialogTitle, Modal, ModalDialog } from '@mui/joy';

export type ArtifactUnpublishDialogProps = {
  open: boolean;
  title: string;
  /** False for a live page with no artifact behind it, where there is nothing to say stays. */
  hasArtifact: boolean;
  pending?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
};

export function ArtifactUnpublishDialog({
  open,
  title,
  hasArtifact,
  pending = false,
  onCancel,
  onConfirm,
}: ArtifactUnpublishDialogProps) {
  const submittedRef = useRef(false);

  useEffect(() => {
    if (!open || !pending) submittedRef.current = false;
  }, [open, pending]);

  return (
    <Modal open={open} onClose={pending ? undefined : onCancel}>
      <ModalDialog role="alertdialog" size="sm" sx={{ maxWidth: 440 }} data-testid="artifact-unpublish-dialog">
        <DialogTitle>Unpublish &quot;{title}&quot;?</DialogTitle>
        <DialogContent>
          The live link stops working for everyone.{hasArtifact && ' The artifact itself stays here.'}
        </DialogContent>
        <DialogActions>
          <Button
            color="danger"
            loading={pending}
            disabled={pending}
            onClick={() => {
              if (pending || submittedRef.current) return;
              submittedRef.current = true;
              onConfirm();
            }}
            data-testid="artifact-unpublish-confirm-btn"
          >
            Unpublish
          </Button>
          <Button variant="plain" color="neutral" onClick={onCancel} disabled={pending}>
            Cancel
          </Button>
        </DialogActions>
      </ModalDialog>
    </Modal>
  );
}

export default ArtifactUnpublishDialog;
