/** A main-side error's own message, with the wrapper Electron puts round a rejected IPC call stripped. */
export function ipcErrorDetail(error: unknown): string {
  const reason = error instanceof Error ? error.message : String(error);
  return reason.replace(/^Error invoking remote method '[^']*': (?:Error(?:: |$))?/, '');
}
