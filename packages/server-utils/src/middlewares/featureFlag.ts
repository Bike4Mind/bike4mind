import { resolveSettingDefinition, SettingKey } from '@bike4mind/common';
import { adminSettingsRepository } from '@bike4mind/database/models/infra/ops/AdminSettingsModel';
import { getSettingByName } from '@bike4mind/utils/settings';
import type { Request, RequestHandler } from 'express';
import { Logger } from '@bike4mind/observability';

/**
 * Single source of truth for coercing an admin-setting value into a boolean.
 * Shared by {@link requireFeatureEnabled} and any inline conditional flag check
 * (e.g. a per-workId gate) so the parsing can't drift between call sites.
 * Fails closed: unknown types and undefined read as disabled.
 */
export function isSettingEnabled(rawValue: unknown): boolean {
  if (typeof rawValue === 'boolean') return rawValue;
  if (typeof rawValue === 'number') return rawValue === 1;
  if (typeof rawValue === 'string') return rawValue === 'true' || rawValue === '1';
  return false;
}

/**
 * Whether an admin feature flag is on, falling back to the setting's default when unset.
 * For a check that cannot be route-wide middleware (one method of a multi-method route, a Slack
 * handler); a read error propagates, so callers fail closed.
 */
export async function isFeatureEnabled(featureName: SettingKey, options?: { skipCache?: boolean }): Promise<boolean> {
  // Cached read (short TTL) rather than a per-request findOne. Every gated route
  // pays this on each call, so the uncached round-trip added up once flags went wide.
  // skipCache is for a read that must show an admin write made on another instance (see getSettingByName).
  const settingValue = await getSettingByName(featureName, { adminSettings: adminSettingsRepository }, options);
  return isSettingEnabled(settingValue ?? resolveSettingDefinition(featureName)?.defaultValue);
}

/**
 * Shared body for flag middleware: 403 FEATURE_DISABLED when the check denies the request, 500 (fail
 * closed) when it throws. Keeping both responses here is what makes every flag gate answer the same
 * way, whichever check it was built from.
 */
export const requireFeature =
  (check: (req: Request) => Promise<boolean>, label: string): RequestHandler =>
  async (req, res, next) => {
    // The Request augmentation that declares requestId lives in apps/client/global.d.ts, outside
    // this package.
    try {
      if (!(await check(req))) {
        return res.status(403).json({
          error: 'Feature not available',
          code: 'FEATURE_DISABLED',
          request_id: (req as { requestId?: string }).requestId,
        });
      }

      next();
    } catch (error) {
      Logger.error(`Error checking ${label}`, { error });
      // Fail closed - deny access on error to be safe
      return res.status(500).json({
        error: 'Unable to verify feature access',
        request_id: (req as { requestId?: string }).requestId,
      });
    }
  };

/**
 * Middleware to enforce server-side feature flag checks.
 * Prevents users from bypassing client-side feature checks via direct API calls.
 *
 * @param featureName - The admin setting key to check (e.g., 'EnableMementos')
 * @returns Express middleware that returns 403 if feature is disabled
 */
export const requireFeatureEnabled = (featureName: SettingKey): RequestHandler =>
  requireFeature(() => isFeatureEnabled(featureName), `feature flag ${featureName}`);
