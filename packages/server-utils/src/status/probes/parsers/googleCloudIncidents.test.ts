import { describe, expect, it } from 'vitest';
import { googleCloud } from './__fixtures__/feeds';
import { parseGoogleCloudIncidents } from './googleCloudIncidents';

describe('google cloud incidents parser', () => {
  it.each([
    ['no incidents', googleCloud.empty, undefined, 'none'],
    ['a resolved outage is ignored', googleCloud.resolved, undefined, 'none'],
    ['an ongoing disruption is minor', googleCloud.ongoingDisruption, undefined, 'minor'],
    ['an ongoing outage is major', googleCloud.ongoingOutage, undefined, 'major'],
    ['information only is no impact', googleCloud.informationOnly, undefined, 'none'],
    ['the product filter drops other products', googleCloud.ongoingOutage, ['Product A'], 'minor'],
    ['the product filter keeps a match', googleCloud.ongoingOutage, ['Product B'], 'major'],
    ['a filter with no match is none', googleCloud.ongoingOutage, ['Product C'], 'none'],
    ['a non-array is unknown', { incidents: [] }, undefined, 'unknown'],
    ['null is unknown', null, undefined, 'unknown'],
  ])('%s', (_name, input, products, expected) => {
    expect(parseGoogleCloudIncidents(input, products)).toBe(expected);
  });
});
