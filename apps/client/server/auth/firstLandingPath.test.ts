import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockFindOneAndUpdate } = vi.hoisted(() => ({ mockFindOneAndUpdate: vi.fn() }));

vi.mock('@bike4mind/database', () => ({ User: { findOneAndUpdate: mockFindOneAndUpdate } }));
vi.mock('@bike4mind/observability', () => ({ Logger: { globalInstance: { error: vi.fn() } } }));

import { consumeFirstLandingPath } from './firstLandingPath';

const resolveWith = (doc: unknown) => mockFindOneAndUpdate.mockReturnValue({ lean: () => Promise.resolve(doc) });

beforeEach(() => vi.clearAllMocks());

describe('consumeFirstLandingPath', () => {
  it('unsets the field in the same write that reads it', async () => {
    resolveWith({ firstLandingPath: '/some/route' });

    await expect(consumeFirstLandingPath('u1')).resolves.toBe('/some/route');

    expect(mockFindOneAndUpdate).toHaveBeenCalledWith(
      { _id: 'u1', firstLandingPath: { $type: 'string' } },
      { $unset: { firstLandingPath: 1 } },
      expect.objectContaining({ returnDocument: 'before', runValidators: true })
    );
  });

  it('returns null when nothing was stamped, so a second consume yields nothing', async () => {
    resolveWith(null);
    await expect(consumeFirstLandingPath('u1')).resolves.toBeNull();
  });

  it('drops a stored value that no longer passes the sanitizer', async () => {
    resolveWith({ firstLandingPath: '//evil.example' });
    await expect(consumeFirstLandingPath('u1')).resolves.toBeNull();
  });

  it('never fails the login when the write throws', async () => {
    mockFindOneAndUpdate.mockImplementation(() => {
      throw new Error('db down');
    });
    await expect(consumeFirstLandingPath('u1')).resolves.toBeNull();
  });
});
