import { timingSafeEqual, createHash, randomBytes } from 'crypto';
import { TOTP_STEP_SECONDS, encodeBase32, generateTOTPSecret, totpAuthUrl, totpCode } from './totp';
import {
  IUserDocument,
  IMFAConfig,
  MFA_MAX_FAILED_ATTEMPTS,
  canAccessAdmin,
  isMfaForcedForUser,
} from '@bike4mind/common';

export interface TOTPSetupData {
  secret: string;
  qrCodeUrl: string;
  manualEntryKey: string;
}

export interface TOTPVerificationResult {
  isValid: boolean;
  usedBackupCode?: string;
}

/**
 * Generate TOTP setup data including secret and QR code. Pass `existingSecret` (base32) to
 * re-render the QR code for a secret already issued instead of minting a new one.
 */
export async function generateTOTPSetup(
  userEmail: string,
  appName: string = process.env.APP_NAME || '',
  existingSecret?: string
): Promise<TOTPSetupData> {
  // No brand fallback: when APP_NAME is unconfigured, label the TOTP entry with just
  // the user's email rather than emitting a stray "(email)" with a leading space.
  const label = appName ? `${appName} (${userEmail})` : userEmail;
  const secret = existingSecret || generateTOTPSecret();
  // mfaEnforcement puts this file on every authenticated request; only setup needs the QR encoder.
  const { default: QRCode } = await import('qrcode');
  const qrCodeUrl = await QRCode.toDataURL(totpAuthUrl(secret, label));
  return {
    secret,
    qrCodeUrl,
    manualEntryKey: secret,
  };
}

/**
 * Match a TOTP token against a secret and return the time step it belongs to, or null. The window
 * of 1 step either side absorbs minor clock drift (industry standard); the earliest matching step
 * wins. Callers that accept a code must also claim the step (see claimTOTPCode) so the code cannot
 * be replayed.
 */
export function matchTOTPStep(secret: string, token: string, window = 1, nowMs = Date.now()): number | null {
  // An empty key is public, so anyone could compute its codes. decryptAtRest returns '' when a
  // stored secret cannot be decrypted, which must fail closed rather than verify.
  if (!secret || !/^\d{6}$/.test(token)) return null;
  const current = Math.floor(nowMs / 1000 / TOTP_STEP_SECONDS);
  const provided = Buffer.from(token);
  for (let step = current - window; step <= current + window; step++) {
    if (timingSafeEqual(Buffer.from(totpCode(secret, step)), provided)) return step;
  }
  return null;
}

/**
 * Hash a backup code for at-rest storage.
 * Codes are high-entropy random strings (10 base32 characters, 50 bits), so a
 * fast SHA-256 is appropriate - no dictionary attack risk, and the migration
 * backfill over thousands of users stays instantaneous.
 */
export function hashBackupCode(code: string): string {
  return createHash('sha256').update(code.trim().toUpperCase()).digest('hex');
}

/**
 * Generate cryptographically secure backup codes for MFA.
 * Returns plaintext codes for display to the user; callers are responsible for
 * hashing them (via hashBackupCode) before storing in the database.
 */
export function generateBackupCodes(count: number = 10): string[] {
  return Array.from({ length: count }, () => encodeBase32(randomBytes(7)).slice(0, 10));
}

/**
 * Verify a backup code against stored hashes.
 * Hashes the provided code and compares against stored SHA-256 hashes using
 * constant-time comparison to prevent timing attacks.
 */
export function verifyBackupCode(userBackupCodes: string[], providedCode: string): TOTPVerificationResult {
  if (!userBackupCodes || !providedCode) {
    return { isValid: false };
  }

  const providedHash = hashBackupCode(providedCode);
  const providedBuf = Buffer.from(providedHash, 'utf8');

  // Use constant-time comparison - all stored hashes are 64-char hex so buffers
  // are always the same length, satisfying timingSafeEqual's requirement.
  let matchIdx = -1;
  for (let i = 0; i < userBackupCodes.length; i++) {
    const storedBuf = Buffer.from(userBackupCodes[i], 'utf8');
    if (storedBuf.length === providedBuf.length && timingSafeEqual(storedBuf, providedBuf)) {
      matchIdx = i;
      break;
    }
  }

  if (matchIdx !== -1) {
    return { isValid: true, usedBackupCode: userBackupCodes[matchIdx] };
  }

  return { isValid: false };
}

/**
 * Test personas never owe MFA enrollment: they exist to exercise the rest of the platform, and MFA
 * has its own e2e coverage. Shared by userRequiresMFA and the server gate (isMfaEnrollmentOwed).
 * A persona holding any admin access is not exempt, matching isPersonaAccount in the persona module.
 */
export function isMfaEnforcementExempt(
  user: Pick<IUserDocument, 'isPersona' | 'isAdmin' | 'adminPermissions' | 'adminRoleIds'>
): boolean {
  return user.isPersona === true && !user.isAdmin && !canAccessAdmin(user);
}

/** When MFA is enforced it applies to every user except the exempt ones (isMfaEnforcementExempt). */
export function userRequiresMFA(user: IUserDocument, enforceMFASetting: boolean): boolean {
  return (enforceMFASetting || isMfaForcedForUser(user)) && !isMfaEnforcementExempt(user);
}

/**
 * True when the user has at least one second factor: an authenticator app or a passkey. Both
 * flags are NOT select:false, so this works even when the user was loaded without the secrets
 * (e.g. OTC login). Every "is MFA on" check must go through here so the factors stay in step.
 */
export function userHasMFAConfigured(user: IUserDocument): user is IUserDocument & { mfa: IMFAConfig } {
  return !!(user.mfa && (user.mfa.totpEnabled || user.mfa.passkeyEnabled));
}

/** True when the user can answer with an authenticator-app code (not just a passkey or backup code). */
export function userHasTotpConfigured(user: IUserDocument): boolean {
  return !!user.mfa?.totpEnabled;
}

export const MAX_FAILED_ATTEMPTS = MFA_MAX_FAILED_ATTEMPTS;

/**
 * Check if user is currently locked out from MFA attempts
 */
export function isUserLockedOut(user: IUserDocument): boolean {
  if (!user.mfa?.lockedUntil) return false;
  return new Date() < new Date(user.mfa.lockedUntil);
}

/**
 * Get remaining lockout time in minutes
 */
export function getLockoutTimeRemaining(user: IUserDocument): number {
  if (!user.mfa?.lockedUntil) return 0;
  const remaining = new Date(user.mfa.lockedUntil).getTime() - Date.now();
  return Math.max(0, Math.ceil(remaining / (60 * 1000)));
}

/**
 * Clear failed attempts on successful verification
 */
export function clearFailedAttempts(mfa: IMFAConfig): IMFAConfig {
  return { ...mfa, failedAttempts: 0, lastFailedAttempt: undefined, lockedUntil: undefined };
}

/**
 * Check if a user is eligible to set up MFA
 */
export function userEligibleForMFA(user: IUserDocument): boolean {
  // All users can enable MFA
  return true;
}

/**
 * Check if a user can disable MFA based on enforcement settings
 * When MFA is enforced, NO user can disable it
 */
export function userCanDisableMFA(user: IUserDocument, enforceMFASetting: boolean): boolean {
  return !enforceMFASetting && !isMfaForcedForUser(user);
}
