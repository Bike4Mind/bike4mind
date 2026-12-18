import type * as ChildProcess from 'node:child_process';
import { promisify } from 'node:util';

/**
 * `node:child_process` with every `execFile` timeout removed, for the labelled runs: the shell scan asks git
 * about the fixture repositories with a short timeout, and on a loaded machine a timed-out answer would
 * change how an item reads. Without one each answer is the same on every run, only slower.
 * Use as `vi.mock('node:child_process', async original => (await import(...)).withoutTimeouts(await original()))`.
 */
export function withoutTimeouts(actual: typeof ChildProcess): typeof ChildProcess {
  const untimed = (options: unknown): unknown =>
    typeof options === 'object' && options !== null ? { ...options, timeout: 0 } : options;
  const execFile = (...params: unknown[]): unknown => {
    // execFile(file, args?, options?, callback?): the options are the first object after the file.
    const optionsAt = params.findIndex(
      (param, index) => index > 0 && !Array.isArray(param) && typeof param === 'object'
    );
    const adjusted =
      optionsAt === -1 ? params : params.map((param, index) => (index === optionsAt ? untimed(param) : param));
    return Reflect.apply(actual.execFile, undefined, adjusted);
  };
  const custom = (actual.execFile as unknown as Record<symbol, (...params: unknown[]) => unknown>)[promisify.custom];
  Object.assign(execFile, {
    [promisify.custom]: (file: unknown, args: unknown, options: unknown) => custom(file, args, untimed(options)),
  });
  return { ...actual, execFile: execFile as unknown as typeof actual.execFile };
}
