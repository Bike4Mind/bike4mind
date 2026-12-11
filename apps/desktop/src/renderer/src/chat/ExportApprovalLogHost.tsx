import { useState } from 'react';
import Snackbar from '@mui/joy/Snackbar';
import { ExportApprovalLogDialog } from './ExportApprovalLogDialog';
import { useExportApprovalLogRequest } from './exportApprovalLogRequests';

/** Mounted once at the router root: the one export dialog, opened by the Help menu or an approval card. */
export function ExportApprovalLogHost() {
  const { open, sessionId, close } = useExportApprovalLogRequest();
  const [saved, setSaved] = useState(false);
  return (
    <>
      {/* Mounted only while open, so each opening starts from the defaults without a stale first preview. */}
      {open && (
        <ExportApprovalLogDialog
          open
          sessionId={sessionId}
          onClose={close}
          onSaved={() => {
            close();
            setSaved(true);
          }}
        />
      )}
      <Snackbar
        open={saved}
        onClose={() => setSaved(false)}
        autoHideDuration={2500}
        size="sm"
        variant="soft"
        color="success"
        anchorOrigin={{ vertical: 'bottom', horizontal: 'center' }}
        data-testid="export-approval-log-toast"
      >
        Approval log saved.
      </Snackbar>
    </>
  );
}
