import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ send: vi.fn() }));

vi.mock('../premium-generated/premiumDataSubjectRegistry.generated', () => ({
  premiumDataSubjectStoragePrefixes: [],
}));
vi.mock('@bike4mind/fab-pipeline', () => ({ createS3Client: () => ({ send: h.send }) }));
vi.mock('sst', () => ({ Resource: { appFilesBucket: { name: 'app-files' } } }));

import { contributedStoragePrefixes, erasableStoragePrefixes, listContributedStorageKeys } from './storagePrefixes';
import type { ContributedStoragePrefix } from './types';

const logger = { error: vi.fn() };
const entry = (prefixFor: (owner: string) => string): ContributedStoragePrefix => ({
  bucket: 'appFilesBucket',
  holds: 'test',
  prefixFor,
});

beforeEach(() => vi.resetAllMocks());

describe('contributedStoragePrefixes', () => {
  it("keeps a prefix that ends in the user's own folder, with the id URI-encoded", () => {
    const prefixes = contributedStoragePrefixes('a b', logger, [[entry(o => `overlay/custom/${o}/`)]]);
    expect(prefixes).toEqual(['overlay/custom/a%20b/']);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it.each([
    ['no trailing slash', (o: string) => `overlay/custom/${o}`],
    ['a shared folder', () => 'overlay/defaults/'],
    ["another user's folder", () => 'overlay/custom/someone-else/'],
    ['a parent segment', (o: string) => `overlay/../${o}/`],
    ['an empty segment', (o: string) => `overlay//${o}/`],
    ['a leading slash', (o: string) => `/overlay/${o}/`],
    ['only the user folder', (o: string) => `${o}/`],
  ])('skips and logs %s', (_name, prefixFor) => {
    expect(contributedStoragePrefixes('u1', logger, [[entry(prefixFor)]])).toEqual([]);
    expect(logger.error).toHaveBeenCalledOnce();
  });

  it('skips a prefixFor that throws or returns a non-string, and keeps the valid ones', () => {
    const prefixes = contributedStoragePrefixes('u1', logger, [
      [
        entry(() => {
          throw new Error('boom');
        }),
        entry(() => undefined as unknown as string),
      ],
      [entry(o => `overlay/custom/${o}/`)],
    ]);
    expect(prefixes).toEqual(['overlay/custom/u1/']);
    expect(logger.error).toHaveBeenCalledTimes(2);
  });

  it('reads the generated overlay list by default', () => {
    expect(contributedStoragePrefixes('u1', logger)).toEqual([]);
  });
});

describe('erasableStoragePrefixes', () => {
  it('returns the valid prefixes', () => {
    expect(erasableStoragePrefixes('u1', [[entry(o => `overlay/custom/${o}/`)]])).toEqual(['overlay/custom/u1/']);
  });

  it('throws, naming the overlay, when any prefix is invalid or prefixFor throws', () => {
    const good = entry(o => `overlay/custom/${o}/`);
    expect(() =>
      erasableStoragePrefixes('u1', [[good, { ...entry(() => 'overlay/defaults/'), holds: 'bad' }]])
    ).toThrow('Invalid overlay storage prefix for: bad');
    const boom = entry(() => {
      throw new Error('boom');
    });
    expect(() => erasableStoragePrefixes('u1', [[good], [boom]])).toThrow('Invalid overlay storage prefix for: test');
  });
});

describe('listContributedStorageKeys', () => {
  it('pages through every valid prefix in the app files bucket', async () => {
    const when = new Date('2026-01-02T03:04:05.000Z');
    h.send
      .mockResolvedValueOnce({
        Contents: [{ Key: 'overlay/custom/u1/a.mp3', Size: 3, LastModified: when }],
        IsTruncated: true,
        NextContinuationToken: 't1',
      })
      .mockResolvedValueOnce({ Contents: [{ Key: 'overlay/custom/u1/b.mp3', Size: 4 }], IsTruncated: false });
    const keys = await listContributedStorageKeys('u1', logger, [[entry(o => `overlay/custom/${o}/`)]]);
    expect(keys).toEqual([
      { key: 'overlay/custom/u1/a.mp3', size: 3, lastModified: '2026-01-02T03:04:05.000Z' },
      { key: 'overlay/custom/u1/b.mp3', size: 4, lastModified: undefined },
    ]);
    expect(h.send.mock.calls.map(([command]) => command.input)).toEqual([
      { Bucket: 'app-files', Prefix: 'overlay/custom/u1/', ContinuationToken: undefined },
      { Bucket: 'app-files', Prefix: 'overlay/custom/u1/', ContinuationToken: 't1' },
    ]);
  });

  it('does not call S3 when no overlay declares a prefix', async () => {
    expect(await listContributedStorageKeys('u1', logger)).toEqual([]);
    expect(h.send).not.toHaveBeenCalled();
  });
});
