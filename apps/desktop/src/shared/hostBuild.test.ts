import { describe, expect, it } from 'vitest';
import { relateHostBuild, type HostBuildRelation } from './hostBuild';

const CANARY = '0.309.0-canary.20261202093015.1a2b3c4d5e6f';
const LATER_CANARY = '0.309.0-canary.20261203101500.0f9e8d7c6b5a';
const DEV = '0.309.0-dev.g1a2b3c4.dirty';
const different: HostBuildRelation = { kind: 'differentBuild', core: '0.309.0' };

describe('relateHostBuild', () => {
  it.each<[string, string, string, HostBuildRelation]>([
    ['identical strings', CANARY, CANARY, { kind: 'same' }],
    ['identical dirty source runs (the string cannot tell their trees apart)', DEV, DEV, { kind: 'same' }],
    ['identical unparseable strings', 'nightly', 'nightly', { kind: 'same' }],
    ['a release and itself with a leading v', 'v0.309.0', '0.309.0', { kind: 'same' }],

    ['a dirty source run against a canary', DEV, CANARY, different],
    ['a canary against a dirty source run', CANARY, DEV, different],
    ['a clean source run against a canary', '0.309.0-dev.g1a2b3c4', CANARY, different],
    ['two source runs', '0.309.0-dev.g1a2b3c4', '0.309.0-dev.g9f8e7d6', different],
    ['a local package against its release', '0.309.0-local.1a2b3c4', '0.309.0', different],
    ['a release against a local package', '0.309.0', '0.309.0-local.1a2b3c4', different],
    ['a release against a canary of its core', '0.309.0', CANARY, different],
    ['a canary against the release of its core', CANARY, '0.309.0', different],
    ['a canary against a preview', CANARY, '0.309.0-pr.42.7', different],
    ['a dirty canary against a clean one', `${CANARY}.dirty`, LATER_CANARY, different],
    ['a canary with no timestamp', '0.309.0-canary.1a2b3c4d5e6f', CANARY, different],
    ['two canaries built in the same second', CANARY, '0.309.0-canary.20261202093015.000000000000', different],
    ['previews of two pull requests', '0.309.0-pr.41.9', '0.309.0-pr.42.7', different],

    ['an earlier canary', CANARY, LATER_CANARY, { kind: 'hostOlder' }],
    ['a later canary', LATER_CANARY, CANARY, { kind: 'hostNewer' }],
    ['an earlier run of the same preview', '0.309.0-pr.42.7', '0.309.0-pr.42.10', { kind: 'hostOlder' }],
    ['a later run of the same preview', '0.309.0-pr.42.10', '0.309.0-pr.42.7', { kind: 'hostNewer' }],

    ['a lower core with any prerelease', '0.308.9-dev.g1a2b3c4.dirty', CANARY, { kind: 'hostOlder' }],
    ['a lower core release against a source run', '0.308.0', DEV, { kind: 'hostOlder' }],
    ['a higher core with any prerelease', '0.310.0-dev.g1a2b3c4.dirty', CANARY, { kind: 'hostNewer' }],
    [
      'a higher core canary against a release',
      '1.0.0-canary.20260101000000.1a2b3c4d5e6f',
      '0.309.0',
      { kind: 'hostNewer' },
    ],
    ['a higher patch', '0.309.1', '0.309.0', { kind: 'hostNewer' }],

    ['an empty host version', '', CANARY, { kind: 'unknown' }],
    ['an empty Desktop version', CANARY, '', { kind: 'unknown' }],
    ['an unparseable host version', 'garbage', CANARY, { kind: 'unknown' }],
    ['an unparseable Desktop version', CANARY, '0.309', { kind: 'unknown' }],
  ])('%s', (_name, hostVersion, desktopVersion, expected) => {
    expect(relateHostBuild(hostVersion, desktopVersion)).toEqual(expected);
  });
});
