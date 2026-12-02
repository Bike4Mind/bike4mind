import { SCHEDULED_JOB_STAGES } from '@bike4mind/infra';
import { USERCONTENT_HOST_SUFFIX } from '../services/publish/validateBundle';
import { Config } from '../utils/config';
import type { TickMode } from './schedule';

type Env = Readonly<Record<string, string | undefined>>;

/** Scheduled where a cron or the self-host worker ticks; manual everywhere else. */
export function statusTickMode(env: Env = process.env, stage: string = Config.STAGE): TickMode {
  return env.B4M_SELF_HOST === 'true' || SCHEDULED_JOB_STAGES.includes(stage) ? 'scheduled' : 'manual';
}

const hostOf = (value: string | undefined): string | null => {
  try {
    return value ? new URL(value).host.toLowerCase() : null;
  } catch {
    return null;
  }
};

/** A bare https origin that is neither the app's own host nor a user-content host; null otherwise. */
export function statusSiteOrigin(env: Env = process.env, appUrl: string | undefined = env.APP_URL): string | null {
  const raw = env.STATUS_PAGE_URL?.trim();
  if (!raw) return null;
  try {
    const url = new URL(raw);
    const bare = url.pathname === '/' && !url.search && !url.hash && !url.username && !url.password;
    if (url.protocol !== 'https:' || !bare) return null;
    const host = url.host.toLowerCase();
    if (host === hostOf(appUrl)) return null;
    if (USERCONTENT_HOST_SUFFIX && host.endsWith(USERCONTENT_HOST_SUFFIX)) return null;
    return url.origin;
  } catch {
    return null;
  }
}

export function statusSiteConfigured(env: Env = process.env, appUrl?: string): boolean {
  return statusSiteOrigin(env, appUrl ?? env.APP_URL) !== null;
}
