import { appFileKeyToCdnPath } from '@bike4mind/server-utils/utils/appFileProxy';

/** Public CDN URL for an email image key. Email needs an absolute URL, so a relative CDN base is resolved against APP_URL. */
export function emailAssetUrl(key: string): string {
  const cdnBase = (process.env.NEXT_PUBLIC_CDN_URL || '').replace(/\/+$/, '');
  const url = `${cdnBase}/${appFileKeyToCdnPath(key)}`;
  // Self-host and personal dev stages use a relative CDN base.
  try {
    return new URL(url, process.env.APP_URL).toString();
  } catch {
    return url;
  }
}
