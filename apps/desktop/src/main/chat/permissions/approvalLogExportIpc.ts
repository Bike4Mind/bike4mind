import { join } from 'node:path';
import type { IpcMain, SaveDialogOptions, WebContents } from 'electron';
import {
  approvalLogExportOptionsSchema,
  type ApprovalLogExportPreview,
  type ApprovalLogExportSaveResult,
} from '@shared/approvalLogExport';
import { IPC_CHANNELS } from '@shared/ipc';
import type { ApprovalLogEntry } from './ApprovalLog';
import { buildApprovalLogExport } from './buildApprovalLogExport';

export type ApprovalLogExportDeps = {
  readEntries(): Promise<ApprovalLogEntry[]>;
  /** The chosen path, or null when the user cancelled. */
  pickSavePath(sender: WebContents, options: SaveDialogOptions): Promise<string | null>;
  writeFile(path: string, content: string): Promise<void>;
  downloadsDirectory(): string;
  now(): Date;
};

/**
 * The approval log export: a preview and a save, both built by buildApprovalLogExport. Nothing
 * leaves the machine; the file is written only where the user picks in the save dialog.
 */
export function registerApprovalLogExportIpc(ipc: Pick<IpcMain, 'handle'>, deps: ApprovalLogExportDeps): void {
  ipc.handle(
    IPC_CHANNELS.permissionsApprovalLogExportPreview,
    async (_event, rawOptions: unknown): Promise<ApprovalLogExportPreview> => {
      const options = approvalLogExportOptionsSchema.safeParse(rawOptions);
      if (!options.success) return { ok: false, error: 'invalid' };
      try {
        const built = buildApprovalLogExport(await deps.readEntries(), options.data);
        return { ok: true, text: built.text, callCount: built.records.length, chatsNamed: built.chatsNamed };
      } catch {
        return { ok: false, error: 'unreadable' };
      }
    }
  );

  ipc.handle(
    IPC_CHANNELS.permissionsApprovalLogExportSave,
    async (event, rawOptions: unknown): Promise<ApprovalLogExportSaveResult> => {
      const options = approvalLogExportOptionsSchema.safeParse(rawOptions);
      if (!options.success) return { ok: false, error: 'invalid' };
      let text: string;
      try {
        text = buildApprovalLogExport(await deps.readEntries(), options.data).text;
      } catch {
        return { ok: false, error: 'unreadable' };
      }
      try {
        const path = await deps.pickSavePath(event.sender, {
          title: 'Save approval log',
          defaultPath: join(
            deps.downloadsDirectory(),
            `approval-log-export-${deps.now().toISOString().slice(0, 10)}.jsonl`
          ),
          filters: [{ name: 'JSON Lines', extensions: ['jsonl'] }],
        });
        if (!path) return { ok: true, saved: false };
        await deps.writeFile(path, text);
        return { ok: true, saved: true };
      } catch {
        return { ok: false, error: 'save-failed' };
      }
    }
  );
}
