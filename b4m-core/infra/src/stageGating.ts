/**
 * Stages that run at full production scale and serve real traffic. Shared with the
 * app tree (admin System Secrets page) so a stage roster cannot drift between the
 * deploy gate and the dashboard that reports on it.
 */
export const PRODUCTION_STAGES: readonly string[] = ['production', 'dev'];

/** Stages that create cron schedules; the infra deploy gate and the status tick's mode both read it. */
export const SCHEDULED_JOB_STAGES: readonly string[] = ['production', 'dev'];

/** Stages that may carry a separate status site. */
export const STATUS_SITE_STAGES: readonly string[] = ['production'];

/** Stages that keep the preview-environment inventory. */
export const PREVIEW_INVENTORY_STAGES: readonly string[] = ['dev'];

/**
 * Returns true when the given stage should have monitoring enabled.
 *
 * - If `monitoredStages` is undefined or empty, returns false unless `envOverride === 'true'`.
 * - `envOverride` is additive: a stage already in `monitoredStages` returns true regardless.
 */
export function isMonitoredStage(
  stage: string,
  monitoredStages: readonly string[] | undefined,
  envOverride?: string
): boolean {
  if (envOverride === 'true') return true;
  if (!monitoredStages || monitoredStages.length === 0) return false;
  return monitoredStages.includes(stage);
}

export const PREVIEW_STAGE_PATTERN = /^pr(?:\d+|-[a-z]+-\d+)$/;

export const STRICT_PREVIEW_STAGE_PATTERN = /^pr(?:-[a-z]+-)?[1-9][0-9]*$/;

export function isPreviewStageName(stage: string | null | undefined): boolean {
  return typeof stage === 'string' && PREVIEW_STAGE_PATTERN.test(stage);
}
