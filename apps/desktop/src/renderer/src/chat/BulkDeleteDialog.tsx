import { useEffect, useRef, useState } from 'react';
import Alert from '@mui/joy/Alert';
import Button from '@mui/joy/Button';
import Checkbox from '@mui/joy/Checkbox';
import DialogActions from '@mui/joy/DialogActions';
import DialogContent from '@mui/joy/DialogContent';
import DialogTitle from '@mui/joy/DialogTitle';
import Modal from '@mui/joy/Modal';
import ModalDialog from '@mui/joy/ModalDialog';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import type { SessionWorktreeRemoval } from '@shared/worktreeRemoval';

export type BulkDeleteSession = {
  id: string;
  title: string;
  /** A Bike4Mind web chat: deleting only removes it from this computer (see DeleteSessionDialog). */
  webChat: boolean;
  /** Whether its worktree can be inspected; only Desktop's own main process can (see sessionCapabilities). */
  inspect: boolean;
};

export type BulkDeleteRequest = { id: string; removeWorktree: boolean; allowDiscard?: boolean };

/**
 * The bulk counterpart of DeleteSessionDialog. Each session is deleted alone, so the unselected
 * nested sessions of a selected parent move to the top level; worktree cleanup is offered per session.
 */
export function BulkDeleteDialog({
  sessions,
  hiddenCount = 0,
  defaultRemoveWorktree = true,
  onConfirm,
  onClose,
}: {
  sessions: readonly BulkDeleteSession[];
  /** Selected sessions the sidebar is not drawing (a search or a closed group hides them). */
  hiddenCount?: number;
  defaultRemoveWorktree?: boolean;
  onConfirm: (requests: BulkDeleteRequest[]) => void;
  onClose: () => void;
}) {
  const [inspections, setInspections] = useState<ReadonlyMap<string, SessionWorktreeRemoval>>(new Map());
  const [removeIds, setRemoveIds] = useState<ReadonlySet<string>>(new Set());
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const seeded = useRef(false);
  const inspectKey = JSON.stringify(sessions.filter(session => session.inspect).map(session => session.id));

  useEffect(() => {
    const ids = JSON.parse(inspectKey) as string[];
    if (ids.length === 0) return;
    let cancelled = false;
    setLoading(true);
    async function inspect() {
      try {
        const found = await Promise.all(
          ids.map(async id => {
            const alone = await window.b4m.chat.inspectWorktreeRemoval(id);
            const inspection =
              alone && !alone.removable && ids.length > 1
                ? await window.b4m.chat.inspectWorktreeRemoval(
                    id,
                    ids.filter(other => other !== id)
                  )
                : alone;
            return { id, inspection };
          })
        );
        if (cancelled) return;
        const removable = new Map<string, SessionWorktreeRemoval>();
        const paths = new Set<string>();
        const defaults = new Set<string>();
        for (const { id, inspection } of found) {
          if (!inspection?.removable || paths.has(inspection.path)) continue;
          paths.add(inspection.path);
          removable.set(id, inspection);
          if (defaultRemoveWorktree && inspection.safe) defaults.add(id);
        }
        setInspections(removable);
        if (!seeded.current) {
          seeded.current = true;
          setRemoveIds(defaults);
        }
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Could not check the worktrees');
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    void inspect();
    return () => {
      cancelled = true;
    };
  }, [inspectKey, defaultRemoveWorktree]);

  const toggle = (id: string, checked: boolean) =>
    setRemoveIds(current => {
      const next = new Set(current);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });

  const confirm = () => {
    onConfirm(
      sessions.map(({ id }) => {
        const inspection = inspections.get(id);
        const removeWorktree = removeIds.has(id) && inspection?.removable === true;
        return { id, removeWorktree, ...(removeWorktree && !inspection?.safe && { allowDiscard: true }) };
      })
    );
  };

  const count = sessions.length;
  const one = count === 1;
  const noun = one ? '1 chat' : `${count} chats`;
  const webCount = sessions.filter(session => session.webChat).length;
  const localCount = count - webCount;
  // Remove only when every chat keeps a web copy; one local chat in the mix is a permanent delete.
  const removeOnly = webCount > 0 && localCount === 0;
  const chats = (n: number, kind: string) => `${n} ${kind} ${n === 1 ? 'chat' : 'chats'}`;
  const withWorktree = sessions.filter(session => inspections.has(session.id));

  return (
    <Modal open onClose={onClose}>
      <ModalDialog role="alertdialog" data-testid="bulk-delete-dialog" sx={{ maxWidth: 520 }}>
        <DialogTitle>{removeOnly ? `Remove ${noun}?` : `Delete ${noun}?`}</DialogTitle>
        <DialogContent data-testid="bulk-delete-message">
          {webCount > 0 && localCount > 0
            ? `This permanently deletes ${chats(localCount, 'local')}. ${chats(webCount, 'web')} ${
                webCount === 1 ? 'is' : 'are'
              } only removed from this computer: ${
                webCount === 1 ? 'it stays' : 'they stay'
              } on Bike4Mind web and won't come back on the next sync.`
            : removeOnly
              ? one
                ? "Removes it from this computer. The web chat stays on Bike4Mind web. It won't come back on the next sync."
                : "Removes them from this computer. Web chats stay on Bike4Mind web. They won't come back on the next sync."
              : one
                ? 'This permanently deletes the chat.'
                : 'This permanently deletes the chats.'}
          {hiddenCount > 0 && (
            <Typography level="body-sm" sx={{ mt: 1 }} data-testid="bulk-delete-hidden-note">
              {hiddenCount >= count
                ? one
                  ? 'This chat is not shown in the list right now.'
                  : 'None of these chats are shown in the list right now.'
                : `${hiddenCount} of these chats ${hiddenCount === 1 ? 'is' : 'are'} not shown in the list right now.`}
            </Typography>
          )}
        </DialogContent>
        {withWorktree.length > 0 && (
          <Stack gap={1} data-testid="bulk-delete-worktrees">
            {withWorktree.map(session => {
              const inspection = inspections.get(session.id);
              const checked = removeIds.has(session.id);
              return (
                <Stack key={session.id} gap={0.25}>
                  <Checkbox
                    data-testid={`bulk-delete-worktree-checkbox-${session.id}`}
                    label={`Remove worktree and branch for ${session.title}`}
                    checked={checked}
                    onChange={event => toggle(session.id, event.target.checked)}
                  />
                  {inspection && (
                    <Typography
                      level="body-sm"
                      color={checked && !inspection.safe ? 'warning' : undefined}
                      data-testid={`bulk-delete-worktree-note-${session.id}`}
                    >
                      {inspection.reason ?? inspection.path}
                    </Typography>
                  )}
                </Stack>
              );
            })}
          </Stack>
        )}
        {error && (
          <Alert color="danger" data-testid="bulk-delete-error">
            {error}
          </Alert>
        )}
        {/* Joy reverses DialogActions by default; the design puts the confirm first, then Cancel. */}
        <DialogActions orientation="horizontal" sx={{ justifyContent: 'flex-end' }}>
          <Button
            variant="solid"
            color="danger"
            disabled={loading}
            onClick={confirm}
            data-testid="bulk-delete-confirm-btn"
          >
            {removeOnly ? `Remove ${count}` : `Delete ${count}`}
          </Button>
          <Button variant="plain" color="neutral" onClick={onClose} data-testid="bulk-delete-cancel-btn">
            Cancel
          </Button>
        </DialogActions>
      </ModalDialog>
    </Modal>
  );
}
