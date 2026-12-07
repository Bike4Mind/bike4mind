import { ConflictError, ForbiddenError, NotFoundError, type RemoteAccessErrorCode } from '@bike4mind/common';

const MESSAGES: Record<RemoteAccessErrorCode, string> = {
  remote_access_disabled: 'Remote access is turned off on this server.',
  client_not_allowed: 'This app cannot make this remote access request.',
  host_not_found: 'No machine with this id is registered to your account.',
  host_relay_disabled: 'Phone access is turned off on this machine.',
  device_revoked: 'This device was removed from your account.',
  host_limit_reached: 'Your account has reached the maximum number of machines.',
};

/** The refusal for `code`, with the status the contracts declare and `errorCode` in the body. */
export function remoteAccessError(code: RemoteAccessErrorCode): ForbiddenError | NotFoundError | ConflictError {
  const info = { errorCode: code };
  switch (code) {
    case 'host_not_found':
      return new NotFoundError(MESSAGES[code], info);
    case 'host_relay_disabled':
    case 'host_limit_reached':
      return new ConflictError(MESSAGES[code], info);
    case 'remote_access_disabled':
    case 'client_not_allowed':
    case 'device_revoked':
      return new ForbiddenError(MESSAGES[code], info);
  }
}
