import React, { useState } from 'react';
import { Button, Checkbox, DialogActions, DialogContent, DialogTitle, Modal, ModalDialog } from '@mui/joy';

export type ArtifactDeleteDialogProps = {
  open: boolean;
  title: string;
  versionCount: number;
  /** The live page's view count, or null when the artifact is not live (no checkbox then). */
  liveViewCount: number | null;
  pending?: boolean;
  onCancel: () => void;
  onConfirm: (options: { unpublish: boolean }) => void;
};

/** Confirms deleting an artifact. A live artifact also offers to take its live page down, on by default. */
export function ArtifactDeleteDialog(props: ArtifactDeleteDialogProps) {
  // Mounted only while open, so every opening starts from the checkbox's default.
  return props.open ? <DeleteDialogBody {...props} /> : null;
}

function DeleteDialogBody({
  open,
  title,
  versionCount,
  liveViewCount,
  pending = false,
  onCancel,
  onConfirm,
}: ArtifactDeleteDialogProps) {
  const isLive = liveViewCount !== null;
  const [unpublish, setUnpublish] = useState(true);

  const versionWord = versionCount === 1 ? 'version is' : 'versions are';
  const viewWord = liveViewCount === 1 ? 'view' : 'views';

  return (
    <Modal open={open} onClose={pending ? undefined : onCancel}>
      <ModalDialog role="alertdialog" size="sm" sx={{ maxWidth: 440 }} data-testid="artifact-delete-dialog">
        <DialogTitle>Delete &quot;{title}&quot;?</DialogTitle>
        <DialogContent>
          {versionCount === 1 ? 'Its only version is removed.' : `All ${versionCount} ${versionWord} removed.`}
          {isLive && ` Its live page has ${liveViewCount} ${viewWord}.`}
          {isLive && (
            <Checkbox
              label="Also take down the live page"
              checked={unpublish}
              onChange={event => setUnpublish(event.target.checked)}
              sx={{ mt: 1.5 }}
              slotProps={{ input: { 'data-testid': 'artifact-delete-unpublish-checkbox' } }}
            />
          )}
        </DialogContent>
        <DialogActions>
          <Button
            color="danger"
            loading={pending}
            onClick={() => onConfirm({ unpublish: isLive && unpublish })}
            data-testid="artifact-delete-confirm-btn"
          >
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

export default ArtifactDeleteDialog;
