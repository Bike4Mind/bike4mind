import { describe, it, expect } from 'vitest';
import { buildPublishS3KeyPrefix, buildPublishUrlPath, canonicalPublishPath } from './paths';

describe('publish paths', () => {
  it('builds canonical S3 key prefixes', () => {
    expect(buildPublishS3KeyPrefix('user', 'u1', 'my-slug')).toBe('user/u1/my-slug/');
    expect(buildPublishS3KeyPrefix('organization', 'org1', 'dash')).toBe('organization/org1/dash/');
  });

  it('builds public URL paths with the right tier prefix', () => {
    expect(buildPublishUrlPath('user', 'u1', 'my-slug')).toBe('/p/u/u1/my-slug');
    expect(buildPublishUrlPath('project', 'p1', 'dash')).toBe('/p/pj/p1/dash');
    expect(buildPublishUrlPath('organization', 'org1', 'dash')).toBe('/p/o/org1/dash');
  });

  it('builds the canonical page path per source kind', () => {
    const base = { publicId: 'pub1', tier: 'user' as const, scopeId: 'u1', slug: 'my-slug' };
    expect(canonicalPublishPath({ ...base, sourceKind: 'reply' })).toBe('/p/r/pub1');
    expect(canonicalPublishPath({ ...base, sourceKind: 'fabfile' })).toBe('/p/f/pub1');
    expect(canonicalPublishPath({ ...base, sourceKind: 'bundle' })).toBe('/p/u/u1/my-slug');
  });
});
