import type { Request, Response } from 'express';
import type { IUserDocument } from '@bike4mind/common';
import { issueBrowserSession } from '@server/auth/issueSession';
import { consumeFirstLandingPath } from '@server/auth/firstLandingPath';
import { grantTrustedDevice, trustedDevicesAllowed } from '@server/auth/trustedDevice';
import { logAuthAudit } from '@server/utils/authAudit';
import { logSecondFactorSignIn, readSignInOrigin } from '@server/auth/signInSecondFactor';

/**
 * The tail shared by every second-factor login route (TOTP/backup code and passkey): mint the
 * full session that replaces the mfaPending token, then honour "remember this device".
 * Call only after the second factor has genuinely been verified.
 */
export async function completeMfaLogin(
  // any: same reason as logAuthAudit - asyncHandler narrows the Request generics per route,
  // and only headers/socket/logger/user are read here.
  req: Request<any, any, any, any, any>,
  res: Response,
  user: IUserDocument,
  { rememberDevice }: { rememberDevice?: boolean }
): Promise<{ accessToken: string; deviceRemembered: boolean; firstLandingPath: string | null }> {
  const origin = readSignInOrigin(req.user);
  const { accessToken } = await issueBrowserSession(req, res, user.id, {
    // Keep the first-factor origin (oauth, okta, otc, emergency) so the active-sessions UI still
    // shows how the user signed in; 'mfa' only when the request carries no origin.
    createdVia: origin?.createdVia ?? 'mfa',
    tokenVersion: user.tokenVersion ?? 0,
  });
  if (origin) await logSecondFactorSignIn(req, user.id, origin);

  // Best-effort: the login already succeeded, so a failed grant must not 500 it; the user is
  // simply challenged again next time.
  let deviceRemembered = false;
  if (rememberDevice) {
    try {
      if (await trustedDevicesAllowed()) {
        const device = await grantTrustedDevice(req, res, user.id);
        deviceRemembered = !!device;
        if (device) {
          await logAuthAudit(req, {
            userId: user.id,
            event: 'trusted_device_granted',
            metadata: { deviceId: device.id, label: device.label, expiresAt: device.expiresAt.toISOString() },
          });
        }
      }
    } catch (err) {
      req.logger?.error('Trusted-device grant failed after successful MFA verification', err);
    }
  }

  const firstLandingPath = await consumeFirstLandingPath(user.id);
  return { accessToken, deviceRemembered, firstLandingPath };
}
