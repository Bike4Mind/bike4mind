import React, { useState } from 'react';
import {
  Button,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControl,
  FormLabel,
  Input,
  Modal,
  ModalDialog,
} from '@mui/joy';

export type ArtifactRenameDialogProps = {
  open: boolean;
  currentTitle: string;
  pending?: boolean;
  onCancel: () => void;
  onSave: (title: string) => void;
};

export function ArtifactRenameDialog(props: ArtifactRenameDialogProps) {
  // Mounted only while open, so the field starts from the current title each time.
  return props.open ? <RenameDialogBody {...props} /> : null;
}

function RenameDialogBody({ open, currentTitle, pending = false, onCancel, onSave }: ArtifactRenameDialogProps) {
  const [title, setTitle] = useState(currentTitle);

  const trimmed = title.trim();
  const canSave = trimmed.length > 0 && trimmed !== currentTitle && !pending;

  return (
    <Modal open={open} onClose={pending ? undefined : onCancel}>
      <ModalDialog size="sm" sx={{ width: 420, maxWidth: '100%' }} data-testid="artifact-rename-dialog">
        <DialogTitle>Rename</DialogTitle>
        <form
          onSubmit={event => {
            event.preventDefault();
            if (canSave) onSave(trimmed);
          }}
        >
          <DialogContent>
            <FormControl>
              <FormLabel>Title</FormLabel>
              <Input
                autoFocus
                value={title}
                onChange={event => setTitle(event.target.value)}
                slotProps={{ input: { maxLength: 200, 'data-testid': 'artifact-rename-input' } }}
              />
            </FormControl>
          </DialogContent>
          <DialogActions sx={{ mt: 2 }}>
            <Button type="submit" loading={pending} disabled={!canSave} data-testid="artifact-rename-save-btn">
              Save
            </Button>
            <Button variant="plain" color="neutral" onClick={onCancel} disabled={pending}>
              Cancel
            </Button>
          </DialogActions>
        </form>
      </ModalDialog>
    </Modal>
  );
}

export default ArtifactRenameDialog;
