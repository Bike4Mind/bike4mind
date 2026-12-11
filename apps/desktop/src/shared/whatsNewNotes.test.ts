import { describe, expect, it } from 'vitest';
import type { WhatsNewFile, WhatsNewVersion } from './whatsNew';
import {
  initialVersions,
  isCoreNewer,
  summarizeCounts,
  versionsSince,
  whatsNewCardFor,
  whatsNewCardText,
  NO_USER_FACING_CHANGES,
} from './whatsNewNotes';

function version(name: string, entries: WhatsNewVersion['entries'] = []): WhatsNewVersion {
  return { version: name, date: '2026-12-01', entries };
}

const FILE: WhatsNewFile = {
  versions: [
    version('0.5.0', [{ category: 'new', text: 'Five' }]),
    version('0.4.0', [
      { category: 'improved', text: 'Four a' },
      { category: 'fixed', text: 'Four b' },
    ]),
    version('0.3.0'),
    version('0.2.0', [{ category: 'fixed', text: 'Two' }]),
    version('0.1.0', [{ category: 'new', text: 'One' }]),
  ],
};

const names = (versions: readonly WhatsNewVersion[]) => versions.map(entry => entry.version);

describe('isCoreNewer', () => {
  it('compares the numeric core and ignores prerelease suffixes', () => {
    expect(isCoreNewer('0.350.0-canary.2', '0.349.9')).toBe(true);
    expect(isCoreNewer('0.350.0-canary.2', '0.350.0')).toBe(false);
    expect(isCoreNewer('0.10.0', '0.9.0')).toBe(true);
  });

  it('never calls an unparseable version newer', () => {
    expect(isCoreNewer('nightly', '0.1.0')).toBe(false);
    expect(isCoreNewer('0.2.0', 'nightly')).toBe(false);
  });
});

describe('versionsSince', () => {
  it('returns versions strictly newer than previous and at most current, newest first', () => {
    expect(names(versionsSince(FILE, '0.2.0', '0.4.0'))).toEqual(['0.4.0', '0.3.0']);
  });

  it('matches a dev build of the current version', () => {
    expect(names(versionsSince(FILE, '0.3.0', '0.4.0-dev.abc123'))).toEqual(['0.4.0']);
  });

  it('returns nothing without a previous version, on the same version, or after a downgrade', () => {
    expect(versionsSince(FILE, null, '0.5.0')).toEqual([]);
    expect(versionsSince(FILE, '0.5.0', '0.5.0')).toEqual([]);
    expect(versionsSince(FILE, '0.5.0', '0.3.0')).toEqual([]);
  });

  it('skips bundled versions that do not parse', () => {
    const file: WhatsNewFile = { versions: [version('weird'), ...FILE.versions] };
    expect(names(versionsSince(file, '0.4.0', '0.5.0'))).toEqual(['0.5.0']);
  });
});

describe('summarizeCounts', () => {
  it('counts entries by category across versions', () => {
    expect(summarizeCounts(FILE.versions)).toEqual({ new: 2, improved: 1, fixed: 2 });
    expect(summarizeCounts([])).toEqual({ new: 0, improved: 0, fixed: 0 });
  });
});

describe('whatsNewCardText', () => {
  it('names the version and the counts since the previous one, omitting zeros', () => {
    expect(whatsNewCardText('0.5.0', '0.3.0', { new: 1, improved: 0, fixed: 2 })).toEqual({
      title: 'Updated to 0.5.0',
      summary: '1 new, 2 fixed since 0.3.0.',
    });
  });

  it('says there are no user-facing changes when every count is zero', () => {
    expect(whatsNewCardText('0.3.0', '0.2.0', { new: 0, improved: 0, fixed: 0 }).summary).toBe(NO_USER_FACING_CHANGES);
  });
});

describe('whatsNewCardFor', () => {
  const launch = { currentVersion: '0.5.0', previousVersion: '0.3.0', seenVersion: null };

  it('offers a card after an upgrade with entries', () => {
    expect(whatsNewCardFor(launch, FILE)).toEqual({
      title: 'Updated to 0.5.0',
      summary: '1 new, 1 improved, 1 fixed since 0.3.0.',
    });
  });

  it('offers none on a first launch, the same version, a downgrade or once seen', () => {
    expect(whatsNewCardFor({ ...launch, previousVersion: null }, FILE)).toBeNull();
    expect(whatsNewCardFor({ ...launch, previousVersion: '0.5.0' }, FILE)).toBeNull();
    expect(whatsNewCardFor({ ...launch, previousVersion: '0.6.0' }, FILE)).toBeNull();
    expect(whatsNewCardFor({ ...launch, seenVersion: '0.5.0' }, FILE)).toBeNull();
  });

  it('offers none when the versions since have no entries', () => {
    expect(whatsNewCardFor({ currentVersion: '0.3.0', previousVersion: '0.2.0', seenVersion: null }, FILE)).toBeNull();
  });

  it('offers one again for a release newer than the seen one', () => {
    expect(whatsNewCardFor({ ...launch, seenVersion: '0.4.0' }, FILE)).not.toBeNull();
  });
});

describe('initialVersions', () => {
  it('opens on the installed version alone without a previous one', () => {
    expect(names(initialVersions(FILE, '0.4.0', null))).toEqual(['0.4.0']);
  });

  it('adds the versions since the last run', () => {
    expect(names(initialVersions(FILE, '0.5.0', '0.2.0'))).toEqual(['0.5.0', '0.4.0', '0.3.0']);
  });

  it('caps the list at five', () => {
    const many: WhatsNewFile = {
      versions: Array.from({ length: 8 }, (_, index) => version(`0.${8 - index}.0`)),
    };
    expect(initialVersions(many, '0.8.0', '0.0.1')).toHaveLength(5);
  });

  it('falls back to the newest bundled version for a build the bundle does not name', () => {
    expect(names(initialVersions(FILE, '0.9.0', null))).toEqual(['0.5.0']);
    expect(initialVersions({ versions: [] }, '0.9.0', null)).toEqual([]);
  });
});
