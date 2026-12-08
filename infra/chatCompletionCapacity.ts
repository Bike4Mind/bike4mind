/**
 * Fargate capacity for the ChatCompletion and subscriberFanoutV2 services.
 *
 * Previews are single-tenant, always-on, and tolerate interruption, and AWS bills Spot well
 * below on-demand, so they run on Spot. `undefined` off-preview is deliberate: SST's
 * `normalizeCapacity()` early-returns on a falsy value, leaving the default
 * `launchType: "FARGATE"`, so production, dev, and personal stages deploy unchanged.
 */
export const chatCompletionCapacity = (isPreview: boolean): 'spot' | undefined => (isPreview ? 'spot' : undefined);

export interface ServiceScaling {
  min: number;
  max: number;
  cpuUtilization?: number;
}

/**
 * MongoDB connections per ChatCompletion task. The db-core default of 2 fits a Lambda serving one
 * request; one task serves many turns at once, each firing several reads in parallel. Atlas sees up
 * to this times the running tasks, more while a deploy overlaps old and new ones.
 */
export const CHAT_COMPLETION_MONGODB_POOL_SIZE = 20;

/** Idle time after which a pooled connection closes, so a quiet task (most previews) does not hold the whole pool. */
export const CHAT_COMPLETION_MONGODB_MAX_IDLE_MS = 5 * 60_000;

/** Task-count bounds for the ChatCompletion service; the preview wake schedule restores the non-prod value. */
export const chatCompletionScaling = (isProd: boolean): ServiceScaling =>
  isProd ? { min: 2, max: 6, cpuUtilization: 70 } : { min: 1, max: 2 };
