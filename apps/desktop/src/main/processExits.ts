type ExitDetails = { reason: string; exitCode: number };

type ProcessHost = {
  on(event: 'child-process-gone', listener: (event: unknown, details: ExitDetails & { type: string }) => void): unknown;
  on(
    event: 'render-process-gone',
    listener: (event: unknown, contents: unknown, details: ExitDetails) => void
  ): unknown;
};

/**
 * Logs why a helper process ended: its type, the reason and the exit code, nothing about what it
 * was running. Helpers stop when idle, so a clean exit is left out, except for the GPU process:
 * that one runs as long as the app does, and what it had drawn is lost with it.
 */
export function logProcessExits(host: ProcessHost): void {
  const log = (type: string, { reason, exitCode }: ExitDetails) => {
    if (reason === 'clean-exit' && type !== 'GPU') return;
    console.warn(`PROCESS: ${type} ended: ${reason}, exit code ${exitCode}`);
  };
  host.on('child-process-gone', (_event, details) => log(details.type, details));
  host.on('render-process-gone', (_event, _contents, details) => log('Renderer', details));
}
