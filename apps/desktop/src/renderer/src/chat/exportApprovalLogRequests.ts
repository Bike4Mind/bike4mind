import { create } from 'zustand';

type ExportApprovalLogRequest = {
  open: boolean;
  /** The chat the dialog starts filtered to, or null for all chats. */
  sessionId: string | null;
  openDialog(sessionId?: string | null): void;
  close(): void;
};

/** Whether the "Export approval log" dialog is open, and the chat an approval card opened it for. */
export const useExportApprovalLogRequest = create<ExportApprovalLogRequest>(set => ({
  open: false,
  sessionId: null,
  openDialog: sessionId => set({ open: true, sessionId: sessionId ?? null }),
  close: () => set({ open: false }),
}));

export function openExportApprovalLog(sessionId?: string | null): void {
  useExportApprovalLogRequest.getState().openDialog(sessionId);
}
