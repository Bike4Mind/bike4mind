import { randomUuid } from '@bike4mind/common';
import { useAccessToken } from '@client/app/hooks/useAccessToken';
import { resolveConsent } from './consentRegion';

const DESKTOP_DOWNLOAD_BEACON_PATH = '/api/analytics/desktop-download';

export type DesktopDownloadPlatform = 'mac' | 'windows' | 'linux';

/** Report a desktop download click, with consent only. Never throws and is never awaited. */
export function beaconDesktopDownload(platform: DesktopDownloadPlatform): void {
  try {
    if (resolveConsent() !== 'granted') return;
    const { accessToken, mfaPending, impersonating } = useAccessToken.getState();
    if (impersonating) return;
    void fetch(DESKTOP_DOWNLOAD_BEACON_PATH, {
      method: 'POST',
      credentials: 'same-origin',
      // The click may navigate away at once.
      keepalive: true,
      headers: {
        'Content-Type': 'application/json',
        ...(accessToken && !mfaPending && { Authorization: `Bearer ${accessToken}` }),
      },
      body: JSON.stringify({ platform, occurrenceId: randomUuid() }),
    }).catch(() => {});
  } catch {
    // Telemetry must not break the download.
  }
}
