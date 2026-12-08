import type { TickMode } from '@bike4mind/server-utils/status/schedule';
import type { TickInput, TickResult } from '@bike4mind/server-utils/status/tick';

export interface StatusTickScriptDeps {
  tickMode: () => TickMode;
  connect: () => Promise<void>;
  disconnect: () => Promise<void>;
  runTick: (input: TickInput) => Promise<TickResult>;
  log: (line: string) => void;
  error: (line: string) => void;
  now?: () => Date;
}

/**
 * One manual status tick for a stage whose tick is not scheduled. Returns the process exit code:
 * 0 when the tick ran, 1 when it was refused or skipped.
 */
export async function runStatusTickScript(deps: StatusTickScriptDeps): Promise<number> {
  if (deps.tickMode() === 'scheduled') {
    deps.error('This stage runs the status tick on a schedule; refusing to tick it by hand.');
    return 1;
  }

  await deps.connect();
  try {
    const result = await deps.runTick({ trigger: 'manual', now: (deps.now ?? (() => new Date()))() });
    deps.log(JSON.stringify(result, null, 2));
    if (!result.ran) {
      const retry = result.retryAfterSeconds ? ` (retry in ${result.retryAfterSeconds}s)` : '';
      deps.error(`Status tick did not run: ${result.reason}${retry}`);
      return 1;
    }
    return 0;
  } finally {
    await deps.disconnect();
  }
}
