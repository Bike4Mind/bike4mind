import { describe, expect, it } from 'vitest';
import { slack } from './__fixtures__/feeds';
import { parseSlackV2 } from './slackV2';

describe('slack v2 parser', () => {
  it.each([
    ['ok with no incidents', slack.ok, 'none'],
    ['an incident is minor', slack.incident, 'minor'],
    ['an outage is major, even beside a notice', slack.outage, 'major'],
    ['a notice alone is no impact', slack.noticeOnly, 'none'],
    ['active without detail is minor', slack.activeWithoutDetail, 'minor'],
    ['a missing status is unknown', slack.missingStatus, 'unknown'],
    ['a missing incident list is unknown', slack.missingIncidents, 'unknown'],
    ['an unrecognised status is unknown', { status: 'degraded', active_incidents: [] }, 'unknown'],
    [
      'an unrecognised status with an incident is unknown',
      { status: 'weird', active_incidents: [{ type: 'incident' }] },
      'unknown',
    ],
    ['null is unknown', null, 'unknown'],
  ])('%s', (_name, input, expected) => {
    expect(parseSlackV2(input)).toBe(expected);
  });
});
