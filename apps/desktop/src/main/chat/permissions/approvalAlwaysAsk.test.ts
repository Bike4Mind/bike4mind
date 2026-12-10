import { describe, expect, it } from 'vitest';
import { APPROVAL_ALWAYS_ASK, APPROVAL_MODE_FOOTNOTES } from '../../../renderer/src/chat/approvalModes';
import { APPROVAL_REASON_CODES } from './approvalReasons';
import { isFloorCode } from './hardFloor';

describe('what Approve for me always asks about', () => {
  const floorCodes = APPROVAL_REASON_CODES.filter(isFloorCode);

  it.each(floorCodes)('has a line for the floor code %s', code => {
    const line = APPROVAL_ALWAYS_ASK[code];
    expect(line).toBeTruthy();
    expect(APPROVAL_MODE_FOOTNOTES.join(' ')).toContain(line);
  });

  it('lists only floor codes', () => {
    expect(Object.keys(APPROVAL_ALWAYS_ASK).sort()).toEqual([...floorCodes].sort());
  });
});
