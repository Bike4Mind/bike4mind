import type { AuthState } from '@shared/auth';
import { HOST_ACCOUNT_DISPLAY_NAME_MAX, HOST_ACCOUNT_EMAIL_MAX, type HostResult } from '@shared/hostProtocol';

export type HostAccount = HostResult<'host/auth/status'>['account'];

/** The account a client may compare with its own, or null until the host is signed in. */
export function accountOf(state: AuthState): HostAccount {
  if (state.status !== 'signed-in' || !state.user) return null;
  const { id, email, nickname, username } = state.user;
  // Clamped to what hostAccountSchema accepts: the account rides in host/initialize, so one
  // over-long nickname would otherwise fail every handshake. An email cut short is no address, so
  // one too long is left out.
  const displayName = (nickname || username)?.slice(0, HOST_ACCOUNT_DISPLAY_NAME_MAX);
  return {
    userId: id,
    environmentUrl: state.environment.url,
    ...(displayName ? { displayName } : {}),
    ...(email && email.length <= HOST_ACCOUNT_EMAIL_MAX ? { email } : {}),
  };
}
