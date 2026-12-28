import React from 'react';
import { Button, DialogActions, DialogContent, DialogTitle, Modal, ModalDialog } from '@mui/joy';

export type OrgArtifactConfirmDialogProps = {
  open: boolean;
  title: string;
  detail: string;
  pending: boolean;
  onCancel: () => void;
  onConfirm: () => void;
  'data-testid': string;
};

/** Confirms a delete on an organization's copy. */
export function OrgArtifactConfirmDialog({
  open,
  title,
  detail,
  pending,
  onCancel,
  onConfirm,
  'data-testid': testId,
}: OrgArtifactConfirmDialogProps) {
  return (
    <Modal open={open} onClose={pending ? undefined : onCancel}>
      <ModalDialog role="alertdialog" size="sm" sx={{ maxWidth: '27.5rem' }} data-testid={testId}>
        <DialogTitle>{title}</DialogTitle>
        <DialogContent>{detail}</DialogContent>
        <DialogActions>
          <Button color="danger" loading={pending} onClick={onConfirm} data-testid={`${testId}-confirm-btn`}>
            Delete
          </Button>
          <Button variant="plain" color="neutral" onClick={onCancel} disabled={pending}>
            Cancel
          </Button>
        </DialogActions>
      </ModalDialog>
    </Modal>
  );
}
