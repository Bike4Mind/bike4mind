import { describe, expect, it } from 'vitest';
import { rejectSnapshot } from './snapshotGuard';

describe('rejectSnapshot', () => {
  it('refuses empty or truncated snapshots and accepts normal drift', () => {
    expect(rejectSnapshot(0, undefined)).toMatch(/empty/i);
    expect(rejectSnapshot(499, 1000)).toMatch(/under half/);
    expect(rejectSnapshot(500, 1000)).toBeNull();
    expect(rejectSnapshot(10, undefined)).toBeNull();
  });
});
