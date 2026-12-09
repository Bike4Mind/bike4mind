import { useState } from 'react';
import Button from '@mui/joy/Button';
import DialogActions from '@mui/joy/DialogActions';
import DialogContent from '@mui/joy/DialogContent';
import DialogTitle from '@mui/joy/DialogTitle';
import Modal from '@mui/joy/Modal';
import ModalDialog from '@mui/joy/ModalDialog';
import Stack from '@mui/joy/Stack';
import Textarea from '@mui/joy/Textarea';
import Typography from '@mui/joy/Typography';
import { DIRECT_BRIEF_MAX_LENGTH } from '@shared/directPrompt';
import type { ProductionDirectApi, ProductionDirectState } from '@shared/productions';
import { studioColor } from '../design/studioTokens';

/** Opens a directed session in the chat view; `prompt` is its first turn, absent when continuing one. */
export type OnDirected = (sessionId: string, prompt?: string) => void | Promise<void>;

type Dialog = { status: 'loading' } | { status: 'ready'; state: ProductionDirectState } | { status: 'closed' };

/**
 * Direct with AI: takes a brief, starts a directed chat session for this production and sends its first turn, as
 * web Studio's Direct does. A production already being directed offers to continue that session.
 */
export function DirectButton({
  productionId,
  disabled,
  onDirected,
  api = window.b4m.productionDirect,
}: {
  productionId: string;
  disabled?: boolean;
  onDirected: OnDirected;
  api?: ProductionDirectApi;
}) {
  const [dialog, setDialog] = useState<Dialog>({ status: 'closed' });
  const [brief, setBrief] = useState('');
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const open = async () => {
    setError(null);
    setDialog({ status: 'loading' });
    const result = await api.state({ id: productionId }).catch((cause: unknown) => ({
      ok: false as const,
      error: { kind: 'failed' as const, message: cause instanceof Error ? cause.message : String(cause) },
    }));
    if (!result.ok) {
      setError(result.error.message);
      setDialog({ status: 'ready', state: { session: null, brief: '' } });
      return;
    }
    setBrief(result.value.brief);
    setDialog({ status: 'ready', state: result.value });
  };

  const close = () => {
    if (!starting) setDialog({ status: 'closed' });
  };

  const start = async () => {
    const trimmed = brief.trim();
    if (!trimmed || starting) return;
    setStarting(true);
    setError(null);
    try {
      const result = await api.start({ id: productionId, brief: trimmed });
      if (!result.ok) {
        setError(result.error.message);
        return;
      }
      await onDirected(result.value.sessionId, result.value.prompt);
      setDialog({ status: 'closed' });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setStarting(false);
    }
  };

  const existing = dialog.status === 'ready' ? dialog.state.session : null;

  return (
    <>
      <Button
        size="sm"
        disabled={disabled}
        loading={dialog.status === 'loading'}
        onClick={() => void open()}
        sx={{ flexShrink: 0, bgcolor: studioColor('accent'), '&:hover': { bgcolor: studioColor('accent-hover') } }}
        data-testid="studio-production-direct-btn"
      >
        Direct with AI
      </Button>
      {dialog.status === 'ready' && (
        <Modal open onClose={close}>
          <ModalDialog sx={{ width: 480, maxWidth: '100%' }} data-testid="studio-production-direct-dialog">
            <DialogTitle>Direct this production</DialogTitle>
            <DialogContent>
              <Stack spacing={1.5}>
                {existing && (
                  <Stack
                    direction="row"
                    spacing={1}
                    alignItems="center"
                    data-testid="studio-production-direct-existing"
                  >
                    <Typography level="body-sm" sx={{ flex: 1, minWidth: 0 }} noWrap>
                      Already directing in &quot;{existing.title}&quot;.
                    </Typography>
                    <Button
                      size="sm"
                      variant="outlined"
                      color="neutral"
                      disabled={starting}
                      onClick={() => {
                        setDialog({ status: 'closed' });
                        void onDirected(existing.sessionId);
                      }}
                      data-testid="studio-production-direct-continue-btn"
                    >
                      Continue it
                    </Button>
                  </Stack>
                )}
                <Textarea
                  minRows={3}
                  value={brief}
                  disabled={starting}
                  placeholder="A 20 second launch ad for our new running shoe"
                  onChange={event => setBrief(event.target.value.slice(0, DIRECT_BRIEF_MAX_LENGTH))}
                  slotProps={{
                    textarea: { 'aria-label': 'Brief', 'data-testid': 'studio-production-direct-brief-input' },
                  }}
                />
                <Typography level="body-xs" sx={{ color: studioColor('text-muted') }}>
                  The director writes the shots, then asks before each step that spends credits.
                </Typography>
                {error && (
                  <Typography
                    level="body-sm"
                    sx={{ color: studioColor('danger') }}
                    data-testid="studio-production-direct-error"
                  >
                    {error}
                  </Typography>
                )}
              </Stack>
            </DialogContent>
            <DialogActions>
              <Button
                loading={starting}
                disabled={!brief.trim()}
                onClick={() => void start()}
                data-testid="studio-production-direct-submit-btn"
              >
                {existing ? 'Start a new direction' : 'Direct'}
              </Button>
              <Button
                variant="plain"
                color="neutral"
                disabled={starting}
                onClick={close}
                data-testid="studio-production-direct-cancel-btn"
              >
                Cancel
              </Button>
            </DialogActions>
          </ModalDialog>
        </Modal>
      )}
    </>
  );
}
