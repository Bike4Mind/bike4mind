/**
 * Resolves the target URL for security scans.
 */

import { requireEnv } from '@bike4mind/common';

/**
 * Get the target URL for a security scan based on stage
 *
 * @param stage - The deployment stage (e.g., 'production', 'staging', 'dev')
 * @returns Target URL for the scan
 */
export function getTargetUrlForStage(stage: string): string {
  // Explicit override wins - and is the ONLY supported way to target a stage other
  // than the one this lambda is deployed to.
  if (process.env.SECURITY_DASHBOARD_WEB_URL) {
    return process.env.SECURITY_DASHBOARD_WEB_URL;
  }

  // SERVER_DOMAIN encodes ONLY this deployment's own apex - `example.com` on prod,
  // `staging.example.com` on staging, `pr<N>.preview.example.com` on a preview - injected
  // into every lambda via DEFAULT_LAMBDA_ENVIRONMENT. So `app.<SERVER_DOMAIN>` is always the
  // CURRENT stage's host, with no brand fallback. We cannot derive another
  // stage's apex from here, so cross-stage dispatch must be given explicitly via
  // SECURITY_DASHBOARD_WEB_URL. Fail loud on a cross-stage request rather than silently
  // reconstruct a wrong/doubly-prefixed host (the previous behaviour).
  const currentStage = process.env.SEED_STAGE_NAME ?? '';
  const norm = (s: string) => (s === 'staging' ? 'dev' : s); // SST stage 'dev' == staging env
  if (stage && currentStage && norm(stage) !== norm(currentStage)) {
    throw new Error(
      `getTargetUrlForStage('${stage}') called from stage '${currentStage}': a deployment can ` +
        `only resolve its own host. Set SECURITY_DASHBOARD_WEB_URL to target another stage.`
    );
  }

  return `https://app.${requireEnv('SERVER_DOMAIN', process.env.SERVER_DOMAIN)}`;
}
