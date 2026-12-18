import { Modal, ModalClose, ModalDialog } from '@mui/joy';
import type { BuiltInBrowserOpener } from '../prLinks';
import { AgentPrDetails } from './AgentPrDetails';

export function AgentPrDialog({
  sessionId,
  title,
  onClose,
  onOpenLink,
}: {
  sessionId: string;
  title: string;
  onClose(): void;
  onOpenLink?: BuiltInBrowserOpener;
}) {
  return (
    <Modal open onClose={onClose} disableEnforceFocus sx={{ zIndex: 'popup' }}>
      <ModalDialog
        aria-labelledby="agent-pr-title"
        data-testid="orchestrator-pr-dialog"
        sx={{ width: 440, maxWidth: 'calc(100vw - 32px)' }}
      >
        <ModalClose data-testid="orchestrator-pr-close" />
        <AgentPrDetails
          sessionId={sessionId}
          title={title}
          titleId="agent-pr-title"
          onDismissed={onClose}
          onOpenLink={onOpenLink}
        />
      </ModalDialog>
    </Modal>
  );
}
