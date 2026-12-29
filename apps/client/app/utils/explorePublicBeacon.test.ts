import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ExplorePublicEventSchema } from '@bike4mind/common';

const fetchMock = vi.fn();

/** A fresh copy of the module is a fresh page load. */
const loadPage = async () => {
  vi.resetModules();
  return import('./explorePublicBeacon');
};

beforeEach(() => {
  fetchMock.mockReset().mockResolvedValue(new Response(null, { status: 204 }));
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe('explorePublicBeacon', () => {
  it('sends only the metric, with no cookies, in a request that outlives the page', async () => {
    const { countExplorePublicEvent } = await loadPage();
    countExplorePublicEvent('signup_click');

    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/explore/public-event');
    expect(init).toMatchObject({ method: 'POST', credentials: 'omit', keepalive: true });
    expect(ExplorePublicEventSchema.parse(JSON.parse(init.body))).toEqual({ metric: 'signup_click' });
  });

  it('counts a visit once per page load', async () => {
    const first = await loadPage();
    first.countExplorePublicVisit();
    first.countExplorePublicVisit();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    (await loadPage()).countExplorePublicVisit();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('never throws when the request cannot be sent', async () => {
    const { countExplorePublicEvent } = await loadPage();
    fetchMock.mockRejectedValueOnce(new TypeError('offline'));
    expect(() => countExplorePublicEvent('page_open')).not.toThrow();
    fetchMock.mockImplementationOnce(() => {
      throw new TypeError('keepalive is not supported');
    });
    expect(() => countExplorePublicEvent('page_open')).not.toThrow();
  });
});
