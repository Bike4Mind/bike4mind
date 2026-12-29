import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockResolveConsent } = vi.hoisted(() => ({ mockResolveConsent: vi.fn() }));
vi.mock('../consentRegion', () => ({ resolveConsent: mockResolveConsent }));

import { useAccessToken } from '@client/app/hooks/useAccessToken';
import { beaconDesktopDownload } from '../desktopDownloadBeacon';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

let fetchMock: ReturnType<typeof vi.fn>;

const sent = () => fetchMock.mock.calls as [string, RequestInit][];
const bodyOf = (init: RequestInit) => JSON.parse(init.body as string) as { occurrenceId: string };

beforeEach(() => {
  fetchMock = vi.fn().mockResolvedValue({ status: 204 });
  vi.stubGlobal('fetch', fetchMock);
  mockResolveConsent.mockReturnValue('granted');
  useAccessToken.setState({ accessToken: null, mfaPending: false, impersonating: false });
});
afterEach(() => vi.unstubAllGlobals());

describe('beaconDesktopDownload', () => {
  it('posts only the platform and a fresh id, in a request that survives navigation', () => {
    beaconDesktopDownload('linux');
    beaconDesktopDownload('linux');

    expect(sent()).toHaveLength(2);
    const [url, init] = sent()[0];
    expect(url).toBe('/api/analytics/desktop-download');
    expect(init).toMatchObject({ method: 'POST', credentials: 'same-origin', keepalive: true });
    expect(bodyOf(init)).toEqual({ platform: 'linux', occurrenceId: expect.stringMatching(UUID) });
    expect(bodyOf(sent()[1][1]).occurrenceId).not.toBe(bodyOf(init).occurrenceId);
    expect(new Headers(init.headers).has('Authorization')).toBe(false);
  });

  it('sends the access token of a signed-in session', () => {
    useAccessToken.setState({ accessToken: 'token' });
    beaconDesktopDownload('mac');

    expect(new Headers(sent()[0][1].headers).get('Authorization')).toBe('Bearer token');
  });

  it('leaves out a token still waiting on a second factor', () => {
    useAccessToken.setState({ accessToken: 'token', mfaPending: true });
    beaconDesktopDownload('mac');

    expect(new Headers(sent()[0][1].headers).has('Authorization')).toBe(false);
  });

  it.each(['denied', 'unset'])('sends nothing when consent is %s', consent => {
    mockResolveConsent.mockReturnValue(consent);
    beaconDesktopDownload('windows');

    expect(sent()).toHaveLength(0);
  });

  it('sends nothing while impersonating', () => {
    useAccessToken.setState({ accessToken: 'token', impersonating: true });
    beaconDesktopDownload('windows');

    expect(sent()).toHaveLength(0);
  });

  it('swallows a rejected request and a throwing fetch', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    expect(() => beaconDesktopDownload('mac')).not.toThrow();

    fetchMock.mockImplementationOnce(() => {
      throw new TypeError('keepalive unsupported');
    });
    expect(() => beaconDesktopDownload('mac')).not.toThrow();
  });
});
