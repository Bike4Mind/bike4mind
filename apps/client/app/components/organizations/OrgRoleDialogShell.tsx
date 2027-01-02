import { useId, type FC, type ReactNode } from 'react';
import { DialogTitle, Modal, ModalDialog } from '@mui/joy';

/** The frame the role dialogs share: 680px, full width on a phone, and it stays open while saving. */
const OrgRoleDialogShell: FC<{
  title: string;
  onClose: () => void;
  busy: boolean;
  width?: number;
  testId: string;
  children: ReactNode;
}> = ({ title, onClose, busy, width = 680, testId, children }) => {
  const titleId = useId();
  return (
    // The Roles tab returns focus itself: the menu item that opened the dialog is gone by then.
    <Modal open disableRestoreFocus onClose={() => !busy && onClose()}>
      <ModalDialog
        aria-labelledby={titleId}
        aria-busy={busy}
        data-testid={testId}
        sx={{ width: { xs: 'calc(100vw - 1rem)', sm: '100%' }, maxWidth: width, overflow: 'auto', p: { xs: 2, sm: 3 } }}
      >
        <DialogTitle id={titleId}>{title}</DialogTitle>
        {children}
      </ModalDialog>
    </Modal>
  );
};

export default OrgRoleDialogShell;
