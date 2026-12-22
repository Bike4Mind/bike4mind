import { appFileKeyToCdnPath } from './appFileProxy';

type EmailAssetEnv = { NEXT_PUBLIC_CDN_URL?: string; APP_URL?: string };

/**
 * Public URL for an email-assets key (or the prefix itself). Self-host and personal dev stages use
 * a relative CDN base; an email needs an absolute URL, so a relative one resolves against APP_URL.
 */
export function emailAssetPublicUrl(
  key: string,
  env: EmailAssetEnv = { NEXT_PUBLIC_CDN_URL: process.env.NEXT_PUBLIC_CDN_URL, APP_URL: process.env.APP_URL }
): string {
  const cdnBase = (env.NEXT_PUBLIC_CDN_URL || '').replace(/\/+$/, '');
  const url = `${cdnBase}/${appFileKeyToCdnPath(key)}`;
  try {
    return new URL(url, env.APP_URL).toString();
  } catch {
    return url;
  }
}
