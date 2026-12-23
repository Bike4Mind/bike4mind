import { describe, expect, it } from 'vitest';
import {
  bonusDeadlineVariables,
  findBonusTokens,
  findUnresolvedBonusTokens,
  unresolvableBonusTokens,
} from './campaignPools';

// 2026-12-21T18:00Z is 12:00 PM in Chicago; claim-by adds the 7 grace days.
const voice = { key: 'voice', endsAt: new Date('2026-12-21T18:00:00Z'), claimGraceDays: 7 };

describe('bonusDeadlineVariables', () => {
  it('fills the bare tokens from the first bonus and a keyed pair for each', () => {
    const vars = bonusDeadlineVariables([
      voice,
      { key: 'chat', endsAt: new Date('2026-12-21T18:00:00Z'), claimGraceDays: 1, timeZone: 'America/New_York' },
    ]);
    expect(vars.bonusEndsAt).toBe('Monday, December 21, 2026, 12:00 PM CT');
    expect(vars.bonusClaimBy).toBe('Monday, December 28, 2026, 12:00 PM CT');
    expect(vars['bonusEndsAt:voice']).toBe(vars.bonusEndsAt);
    expect(vars['bonusEndsAt:chat']).toBe('Monday, December 21, 2026, 1:00 PM ET');
    expect(vars['bonusClaimBy:chat']).toBe('Tuesday, December 22, 2026, 1:00 PM ET');
  });

  it('reads a bonus without a stored zone in Central time, and gives nothing without bonuses', () => {
    expect(bonusDeadlineVariables([{ ...voice, timeZone: undefined }]).bonusEndsAt).toBe(
      'Monday, December 21, 2026, 12:00 PM CT'
    );
    expect(bonusDeadlineVariables([])).toEqual({});
  });
});

describe('bonus token detection', () => {
  it('finds each distinct bare and keyed token across texts, ignoring others', () => {
    expect(
      findBonusTokens('{{bonusEndsAt}} {{gearLink}}', undefined, '{{bonusClaimBy:voice}} {{bonusEndsAt}} {{bonusEnds}}')
    ).toEqual(['{{bonusEndsAt}}', '{{bonusClaimBy:voice}}']);
    expect(findUnresolvedBonusTokens('Ends Monday CT')).toEqual([]);
  });

  it('lists only the tokens the deadlines cannot fill', () => {
    const deadlines = bonusDeadlineVariables([voice]);
    expect(unresolvableBonusTokens(deadlines, '{{bonusEndsAt}} {{bonusClaimBy:voice}} {{bonusEndsAt:gone}}')).toEqual([
      '{{bonusEndsAt:gone}}',
    ]);
    expect(unresolvableBonusTokens({}, '{{bonusClaimBy}}')).toEqual(['{{bonusClaimBy}}']);
  });
});
