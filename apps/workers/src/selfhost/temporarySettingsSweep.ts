import { runTemporarySettingsSweep } from '../cron/temporarySettingsSweep';
import type { SelfHostWorker } from './selfHostWorker';

/** Matches the hosted temporarySettingsSweep cron's rate(5 minutes) in infra/cron.ts. */
export const TEMPORARY_SETTINGS_SWEEP_INTERVAL_MS = 5 * 60 * 1000;

export function registerTemporarySettingsSweep(worker: Pick<SelfHostWorker, 'registerScheduledTask'>): void {
  worker.registerScheduledTask('temporarySettingsSweep', TEMPORARY_SETTINGS_SWEEP_INTERVAL_MS, async () => {
    await runTemporarySettingsSweep();
  });
}
