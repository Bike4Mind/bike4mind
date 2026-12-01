import { describe, expect, it } from 'vitest';
import { statuspage } from './__fixtures__/feeds';
import { parseStatuspageV2 } from './statuspageV2';

describe('statuspage v2 parser', () => {
  it.each([
    ['none', statuspage.none, 'none'],
    ['minor', statuspage.minor, 'minor'],
    ['major', statuspage.major, 'major'],
    ['critical', statuspage.critical, 'critical'],
    ['a missing indicator is unknown', statuspage.missingIndicator, 'unknown'],
    ['an unrecognised indicator is unknown', statuspage.unrecognisedIndicator, 'unknown'],
    ['no status object is unknown', statuspage.noStatus, 'unknown'],
    ['null is unknown', null, 'unknown'],
    ['a string is unknown', 'ok', 'unknown'],
    ['an array is unknown', [], 'unknown'],
  ])('%s', (_name, input, expected) => {
    expect(parseStatuspageV2(input)).toBe(expected);
  });
});
