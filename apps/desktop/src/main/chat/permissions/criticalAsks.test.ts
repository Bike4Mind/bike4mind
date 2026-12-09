import { describe, expect, it } from 'vitest';
import { APPROVAL_REASON_CODES } from './approvalReasons';
import { CRITICALITY } from './criticalAsks';
import { isFloorCode } from './hardFloor';

describe('the critical table', () => {
  it('names every reason code', () => {
    expect(Object.keys(CRITICALITY).sort()).toEqual([...APPROVAL_REASON_CODES].sort());
  });

  it('is critical for exactly the hard-floor codes', () => {
    const critical = APPROVAL_REASON_CODES.filter(code => CRITICALITY[code] === 'critical');
    expect(critical.sort()).toEqual(APPROVAL_REASON_CODES.filter(isFloorCode).sort());
  });

  it.each([
    'unfollowable',
    'git-signing',
    'git-unlisted',
    'outbound-write',
    'sandbox-escape',
    'discards-changes',
  ] as const)('lets %s run', code => {
    expect(CRITICALITY[code]).toBe('non-critical');
  });

  it.each(['refused', 'ask-rule'] as const)('leaves %s as it was', code => {
    expect(CRITICALITY[code]).toBe('unchanged');
  });
});
