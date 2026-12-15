import { useState, type FormEvent } from 'react';
import Alert from '@mui/joy/Alert';
import Button from '@mui/joy/Button';
import Checkbox from '@mui/joy/Checkbox';
import DialogActions from '@mui/joy/DialogActions';
import DialogContent from '@mui/joy/DialogContent';
import DialogTitle from '@mui/joy/DialogTitle';
import FormControl from '@mui/joy/FormControl';
import FormLabel from '@mui/joy/FormLabel';
import Input from '@mui/joy/Input';
import Modal from '@mui/joy/Modal';
import ModalDialog from '@mui/joy/ModalDialog';

/*
 * The three confirmations an artifact action opens. Their copy is word for word the web library's
 * dialogs: one product, two surfaces, so a person who knows one knows the other. Each is mounted
 * only while open, so every opening starts from its defaults (the delete checkbox is on).
 */

interface DialogShell {
  pending: boolean;
  /** Why the last attempt failed; the dialog stays open and its button retries. */
  error: string | null;
  onCancel: () => void;
}

export interface DeleteDialogProps extends DialogShell {
  title: string;
  versionCount: number;
  /** The newest live page's view count, or null when the artifact is not live (no checkbox then). */
  liveViewCount: number | null;
  liveCount: number;
  onConfirm: (options: { unpublish: boolean }) => void;
}

export function ArtifactDeleteDialog({
  title,
  versionCount,
  liveViewCount,
  liveCount,
  pending,
  error,
  onCancel,
  onConfirm,
}: DeleteDialogProps) {
  const isLive = liveViewCount !== null;
  const [unpublish, setUnpublish] = useState(true);
  const viewWord = liveViewCount === 1 ? 'view' : 'views';
  const manyLive = liveCount > 1;
  const liveSummary = manyLive
    ? ` It has ${liveCount} live pages; the newest has ${liveViewCount} ${viewWord}.`
    : ` Its live page has ${liveViewCount} ${viewWord}.`;

  return (
    <Modal open onClose={pending ? undefined : onCancel}>
      <ModalDialog role="alertdialog" size="sm" sx={{ maxWidth: 440 }} data-testid="artifacts-place-delete-dialog">
        <DialogTitle>Delete &quot;{title}&quot;?</DialogTitle>
        <DialogContent>
          {versionCount === 1 ? 'Its only version is removed.' : `All ${versionCount} versions are removed.`}
          {isLive && liveSummary}
          {isLive && (
            <Checkbox
              label={manyLive ? `Also take down all ${liveCount} of its live pages` : 'Also take down its live page'}
              checked={unpublish}
              onChange={event => setUnpublish(event.target.checked)}
              sx={{ mt: 1.5 }}
              slotProps={{ input: { 'data-testid': 'artifacts-place-delete-unpublish-checkbox' } }}
            />
          )}
          {error && (
            <Alert color="danger" variant="soft" size="sm" sx={{ mt: 1.5 }} data-testid="artifacts-place-dialog-error">
              {error}
            </Alert>
          )}
        </DialogContent>
        <DialogActions>
          <Button
            color="danger"
            loading={pending}
            onClick={() => onConfirm({ unpublish: isLive && unpublish })}
            data-testid="artifacts-place-delete-confirm-btn"
          >
            Delete
          </Button>
          <Button variant="plain" color="neutral" disabled={pending} onClick={onCancel}>
            Cancel
          </Button>
        </DialogActions>
      </ModalDialog>
    </Modal>
  );
}

export interface UnpublishDialogProps extends DialogShell {
  title: string;
  onConfirm: () => void;
}

export function ArtifactUnpublishDialog({ title, pending, error, onCancel, onConfirm }: UnpublishDialogProps) {
  return (
    <Modal open onClose={pending ? undefined : onCancel}>
      <ModalDialog role="alertdialog" size="sm" sx={{ maxWidth: 440 }} data-testid="artifacts-place-unpublish-dialog">
        <DialogTitle>Unpublish &quot;{title}&quot;?</DialogTitle>
        <DialogContent>
          The live link stops working for everyone. The artifact itself stays here.
          {error && (
            <Alert color="danger" variant="soft" size="sm" sx={{ mt: 1.5 }} data-testid="artifacts-place-dialog-error">
              {error}
            </Alert>
          )}
        </DialogContent>
        <DialogActions>
          <Button
            color="danger"
            loading={pending}
            onClick={onConfirm}
            data-testid="artifacts-place-unpublish-confirm-btn"
          >
            Unpublish
          </Button>
          <Button variant="plain" color="neutral" disabled={pending} onClick={onCancel}>
            Cancel
          </Button>
        </DialogActions>
      </ModalDialog>
    </Modal>
  );
}

export interface RenameDialogProps extends DialogShell {
  currentTitle: string;
  onSave: (title: string) => void;
}

export function ArtifactRenameDialog({ currentTitle, pending, error, onCancel, onSave }: RenameDialogProps) {
  const [title, setTitle] = useState(currentTitle);
  const trimmed = title.trim();
  const canSave = !pending && trimmed !== '' && trimmed !== currentTitle.trim();

  // A form, so Enter saves; Escape is the Modal's own.
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (canSave) onSave(trimmed);
  };

  return (
    <Modal open onClose={pending ? undefined : onCancel}>
      <ModalDialog size="sm" sx={{ maxWidth: 400, width: '100%' }} data-testid="artifacts-place-rename-dialog">
        <form onSubmit={submit}>
          <DialogTitle>Rename</DialogTitle>
          <DialogContent sx={{ pt: 1 }}>
            <FormControl>
              <FormLabel>Title</FormLabel>
              <Input
                autoFocus
                value={title}
                onChange={event => setTitle(event.target.value)}
                slotProps={{
                  input: {
                    'data-testid': 'artifacts-place-rename-input',
                    maxLength: 255,
                    onFocus: event => event.currentTarget.select(),
                  },
                }}
              />
            </FormControl>
            {error && (
              <Alert
                color="danger"
                variant="soft"
                size="sm"
                sx={{ mt: 1.5 }}
                data-testid="artifacts-place-dialog-error"
              >
                {error}
              </Alert>
            )}
          </DialogContent>
          <DialogActions sx={{ pt: 2 }}>
            <Button type="submit" loading={pending} disabled={!canSave} data-testid="artifacts-place-rename-save-btn">
              Save
            </Button>
            <Button variant="plain" color="neutral" disabled={pending} onClick={onCancel}>
              Cancel
            </Button>
          </DialogActions>
        </form>
      </ModalDialog>
    </Modal>
  );
}
