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

  it.each(['unfollowable', 'git-signing', 'git-unlisted', 'outbound-write', 'discards-changes'] as const)(
    'lets %s run',
    code => {
      expect(CRITICALITY[code]).toBe('runs');
    }
  );

  it('refuses a refused command', () => {
    expect(CRITICALITY.refused).toBe('refuses');
  });

  it.each(['ask-rule', 'loop', 'sandbox-escape', 'interactive'] as const)('asks for %s', code => {
    expect(CRITICALITY[code]).toBe('asks');
  });
});
