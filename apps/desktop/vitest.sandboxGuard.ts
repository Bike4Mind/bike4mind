import { SANDBOX_ENV } from './src/main/chat/tools/commandLaunch';

export const SETTINGS_FIXTURES_IN_SANDBOX =
  'This suite writes Claude settings fixtures, which the Desktop sandbox does not allow. Run it outside the sandbox.';

/**
 * For a suite whose fixtures are `.claude/settings*` files at the names the code under test reads. Fails once,
 * with a clear message, instead of once per refused write; never skips, so a run in the sandbox does not read green.
 */
export function requireOutsideSandbox(): void {
  if (process.env[SANDBOX_ENV] === '1') throw new Error(SETTINGS_FIXTURES_IN_SANDBOX);
}
