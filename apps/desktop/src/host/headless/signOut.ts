import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { createHeadlessHostAuth, type HeadlessHostAuthOptions, VAULT_FILE_NAME } from '../auth/HeadlessHostAuth';
import { HOST_EXIT_CODES, type HostExitCode } from './exitCodes';
import type { HostLogger } from './logging';

/** Bounds the server-side logout, which is best effort; on timeout or error the vault file is deleted. */
export const SIGN_OUT_TIMEOUT_MS = 10_000;

export type SignOutOptions = {
  dataDirectory: string;
  version: string;
  logger: HostLogger;
  timeoutMs?: number;
  createAuth?: typeof createHeadlessHostAuth;
  /** Passed through to the auth; tests set `secretKeyStore: null`. */
  auth?: Partial<HeadlessHostAuthOptions>;
};

/**
 * Signs the host out: revokes the session server-side when it can and clears the stored sign-in.
 * Succeeds when there is no session. Desktop runs it before deleting a remote host's data directory.
 */
export async function runSignOut(options: SignOutOptions): Promise<HostExitCode> {
  const { dataDirectory, version, logger } = options;
  const auth = (options.createAuth ?? createHeadlessHostAuth)({
    dataDirectory,
    logger,
    userAgent: `b4m-host/${version}`,
    ...options.auth,
  });
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<'timeout'>(resolve => {
    timer = setTimeout(() => resolve('timeout'), options.timeoutMs ?? SIGN_OUT_TIMEOUT_MS);
  });
  try {
    const outcome = await Promise.race([
      (async () => {
        await auth.initialize();
        await auth.signOut();
        return 'done' as const;
      })(),
      timeout,
    ]);
    if (outcome === 'timeout') {
      // AuthService clears the vault only after the logout request, and bin.ts exits right after
      // this returns, so the request still pending would otherwise leave the sign-in stored.
      logger.warn('signing out did not finish in time; deleting the stored sign-in');
      await rm(join(dataDirectory, VAULT_FILE_NAME), { force: true });
      return HOST_EXIT_CODES.failure;
    }
    return HOST_EXIT_CODES.ok;
  } catch (error) {
    logger.warn(`could not sign out: ${error instanceof Error ? error.message : String(error)}`);
    await rm(join(dataDirectory, VAULT_FILE_NAME), { force: true });
    return HOST_EXIT_CODES.failure;
  } finally {
    clearTimeout(timer);
    auth.dispose();
  }
}
