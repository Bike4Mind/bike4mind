import { describe, expect, it } from 'vitest';
import type { TownMethod } from '@shared/town';
import { TOWN_BODY_LIMIT, TOWN_SCENE_BODY_LIMIT, townRouteFor, townSettings } from './townRoutes';

const AGENT = '0123456789abcdef01234567';

describe('townRouteFor', () => {
  it.each<[TownMethod, string]>([
    ['GET', '/api/premium-tavern/quests'],
    ['DELETE', '/api/premium-tavern/quests/42'],
    ['PATCH', '/api/premium-tavern/a/b?x=1&y=2'],
    ['GET', '/api/agents'],
    ['GET', '/api/agents?limit=50'],
    ['GET', `/api/agents/${AGENT}`],
    ['GET', '/api/cc-bridge/agents'],
    ['GET', '/api/cc-bridge/events?instanceId=1'],
    ['POST', '/api/cc-bridge/command'],
    ['POST', '/api/ai/tavern-conversation'],
    ['POST', '/api/ai/barkeep-chat'],
    ['POST', '/api/sessions/create'],
    ['GET', '/api/settings/fetch'],
    ['GET', '/api/premium-pi/cached-team-activity'],
    ['GET', '/api/premium-pi/team-activity'],
    ['GET', '/api/premium-pi/member-metrics?login=sam-example'],
    ['GET', '/api/premium-pi/developer-activity?login=Sam99_example'],
  ])('sends %s %s as written', (method, path) => {
    expect(townRouteFor(method, path)?.url).toBe(path);
  });

  it('reads the allowlist on the path alone, so a query may hold what a path may not', () => {
    for (const path of [
      '/api/agents?filter%5Bowner%5D=me&next=%2Fa%2Fb',
      '/api/premium-tavern/quests?at=../../x&back=%5C%2e%2e',
      '/api/premium-tavern/quests?url=https://example.com/a//b',
    ]) {
      expect(townRouteFor('GET', path)?.url, path).toBe(path);
    }
  });

  it.each([
    ['an encoded slash', '/api/premium-tavern/..%2f..%2fapi%2fusers'],
    ['an encoded slash, upper case', '/api/premium-tavern/a%2Fb'],
    ['an encoded backslash', '/api/premium-tavern/a%5cb'],
    ['a dot segment', '/api/premium-tavern/../users'],
    ['a single dot segment', '/api/premium-tavern/./quests'],
    ['an encoded dot segment', '/api/premium-tavern/%2e%2e/users'],
    ['a half-encoded dot segment', '/api/premium-tavern/.%2E/users'],
    ['a doubly encoded dot segment', '/api/premium-tavern/%252e%252e/users'],
    ['a backslash', '/api/premium-tavern/..\\users'],
    ['an absolute URL', 'https://example.com/api/premium-tavern/quests'],
    ['a protocol-relative URL', '//example.com/api/premium-tavern/quests'],
    ['a backslashed host', '/\\example.com/api/premium-tavern/quests'],
    ['an empty segment', '/api/premium-tavern//quests'],
    ['a similar prefix', '/api/premium-tavernx/quests'],
    ['another premium area', '/api/premium-other/quests'],
    ['the bare prefix', '/api/premium-tavern/'],
    ['the prefix without its slash', '/api/premium-tavern'],
    ['another case', '/API/premium-tavern/quests'],
    ['a relative path', 'api/premium-tavern/quests'],
    ['a fragment', '/api/premium-tavern/quests#x'],
    ['a newline the parser would drop', '/api/premium-tavern/.\n./users'],
    ['a tab the parser would drop', '/api/premium-tavern/.\t./users'],
    ['a longer shared path', '/api/agents/all'],
    ['a shared path with a tail slash', '/api/agents/'],
    ['a similar shared path', '/api/agentsx'],
    ['pairing', '/api/cc-bridge/pair'],
    ['an unlisted route', '/api/users/me'],
    ['nothing', ''],
  ])('refuses %s', (_name, path) => {
    expect(townRouteFor('GET', path)).toBeNull();
  });

  it.each<[TownMethod, string]>([
    ['POST', '/api/agents'],
    ['DELETE', `/api/agents/${AGENT}`],
    ['POST', '/api/settings/fetch'],
    ['GET', '/api/cc-bridge/command'],
    ['PUT', '/api/ai/barkeep-chat'],
    ['GET', '/api/sessions/create'],
    ['POST', '/api/premium-pi/team-activity'],
    ['DELETE', '/api/premium-pi/member-metrics?login=sam'],
  ])('refuses %s %s, a listed path with another method', (method, path) => {
    expect(townRouteFor(method, path)).toBeNull();
  });

  it('takes one agent by its 24 hex id only, with no more path and no query', () => {
    for (const tail of [
      AGENT.slice(1),
      `${AGENT}0`,
      `${AGENT.slice(1)}g`,
      `${AGENT}/`,
      `${AGENT}/sessions`,
      `${AGENT}?x=1`,
      `${AGENT}?`,
    ]) {
      expect(townRouteFor('GET', `/api/agents/${tail}`), tail).toBeNull();
    }
  });

  it('takes the settings with no query', () => {
    expect(townRouteFor('GET', '/api/settings/fetch?all=1')).toBeNull();
    expect(townRouteFor('GET', '/api/settings/fetch?')).toBeNull();
  });

  it('takes the team activity with no query, and no neighbour of it', () => {
    for (const tail of [
      'cached-team-activity?',
      'team-activity?login=sam',
      'team-activity?refresh=true',
      'team-activity/',
      'team-activity/sam',
      'team-activityx',
      'repos',
    ]) {
      expect(townRouteFor('GET', `/api/premium-pi/${tail}`), tail).toBeNull();
    }
  });

  it.each(['member-metrics', 'developer-activity'])('takes %s for one GitHub login and nothing else', route => {
    for (const query of [
      '',
      '?',
      '?login=',
      '?login',
      '?user=sam',
      '?Login=sam',
      '?login=sam&login=kim',
      '?login=sam&days=30',
      '?days=30&login=sam',
      '?login=sam&',
      '?login=s%61m',
      '?login=sam%26days=30',
      '?login=sam+kim',
      '?login=-sam',
      '?login=sam-',
      '?login=sam--kim',
      '?login=sam.kim',
      '?login=sam[bot]',
      '?login=../sam',
      `?login=${'a'.repeat(40)}`,
    ]) {
      expect(townRouteFor('GET', `/api/premium-pi/${route}${query}`), query).toBeNull();
    }
    expect(townRouteFor('GET', `/api/premium-pi/${route}?login=${'a'.repeat(39)}`)).not.toBeNull();
  });

  it('allows a larger body on the two scene routes alone', () => {
    const limit = (method: TownMethod, path: string) => townRouteFor(method, path)?.bodyLimit;
    expect(limit('POST', '/api/premium-tavern/mention')).toBe(TOWN_SCENE_BODY_LIMIT);
    expect(limit('POST', '/api/premium-tavern/trigger-heartbeat')).toBe(TOWN_SCENE_BODY_LIMIT);
    expect(limit('PUT', '/api/premium-tavern/mention')).toBe(TOWN_BODY_LIMIT);
    expect(limit('POST', '/api/premium-tavern/mention/x')).toBe(TOWN_BODY_LIMIT);
    expect(limit('POST', '/api/premium-tavern/quests')).toBe(TOWN_BODY_LIMIT);
  });
});

describe('townSettings', () => {
  it('keeps the two switches, name and value only', () => {
    const rows = [
      { _id: '1', settingName: 'EnableFmpFinancialData', settingValue: true, updatedBy: 'someone' },
      { settingName: 'EnableDungeonLifecycle', settingValue: 'false', secret: 'x' },
      { settingName: 'enabledungeonlifecycle', settingValue: true },
      { settingName: 'SomeOtherSetting', settingValue: 'private' },
      'EnableDungeonLifecycle',
      null,
    ];
    expect(townSettings(rows)).toEqual([
      { settingName: 'EnableFmpFinancialData', settingValue: true },
      { settingName: 'EnableDungeonLifecycle', settingValue: 'false' },
    ]);
  });

  it('answers an unexpected shape with nothing', () => {
    for (const data of [undefined, null, 'x', { settings: [] }, { settingName: 'EnableDungeonLifecycle' }]) {
      expect(townSettings(data)).toEqual([]);
    }
  });
});
