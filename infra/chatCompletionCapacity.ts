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

/** Task-count bounds for the ChatCompletion service; the preview wake schedule restores the non-prod value. */
export const chatCompletionScaling = (isProd: boolean): ServiceScaling =>
  isProd ? { min: 2, max: 6, cpuUtilization: 70 } : { min: 1, max: 2 };

/** subscriberFanoutV2 runs a fixed task count on every stage; the preview wake schedule restores it. */
export const SUBSCRIBER_FANOUT_TASKS = { min: 1, max: 1 } as const satisfies ServiceScaling;

/**
 * `scaling` for subscriberFanoutV2. At a fixed task count SST's default CPU and memory target
 * tracking can never act, so previews turn both off; the scalable target the preview sleep
 * schedules act on is created either way. `undefined` off-preview keeps SST's defaults, so
 * other stages deploy unchanged.
 */
export const subscriberFanoutScaling = (isPreview: boolean) =>
  isPreview ? ({ ...SUBSCRIBER_FANOUT_TASKS, cpuUtilization: false, memoryUtilization: false } as const) : undefined;
