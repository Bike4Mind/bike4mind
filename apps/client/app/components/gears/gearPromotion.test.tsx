import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import type { GearStatus } from '@client/app/hooks/useGearsStatus';
import type { GearPromotionState, GearPromotionView } from '@client/lib/gears/promotion';
import {
  claimCredits,
  findPromotion,
  formatPromotionDate,
  GearPromotionBanner,
  GearPromotionNote,
} from './gearPromotion';

vi.mock('@client/app/hooks/useIsMobile', () => ({ useIsMobile: () => false }));

const appTheme = extendTheme({ ...getThemeConfig() });
const Wrapper = ({ children }: { children: React.ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

const voice = {
  key: 'voice',
  kind: 'skill',
  unlocked: false,
  credits: 250,
  title: 'Voice',
  tagline: '',
  intro: '',
  cta: '',
  ctaAction: '',
} as GearStatus;

const promo = (state: GearPromotionState, overrides: Partial<GearPromotionView> = {}): GearPromotionView => ({
  key: 'dec-voice',
  credits: 250,
  state,
  startsAt: '2026-12-01T12:00:00.000Z',
  endsAt: '2026-12-25T12:00:00.000Z',
  claimBy: '2027-01-01T12:00:00.000Z',
  title: null,
  blurb: 'Finish a voice call of 30 seconds or more by Dec 25.',
  ...overrides,
});

// Dates render in the reader's time zone, so expectations are built with the same formatter.
const ENDS = formatPromotionDate('2026-12-25T12:00:00.000Z');
const STARTS = formatPromotionDate('2026-12-01T12:00:00.000Z');
const CLAIM_BY = formatPromotionDate('2027-01-01T12:00:00.000Z');
const IN_WINDOW = new Date('2026-12-10T00:00:00.000Z');
const IN_GRACE = new Date('2026-12-28T00:00:00.000Z');
const PAST_CLAIM_BY = new Date('2027-01-02T00:00:00.000Z');

describe('formatPromotionDate', () => {
  it('reads weekday, date, time and time zone', () => {
    expect(ENDS).toMatch(/^[A-Z][a-z]{2}, Dec 2[45], \d{1,2}:\d{2}\s?[AP]M \S+$/);
  });
});

describe('GearPromotionNote', () => {
  it.each([
    ['not_started', 'Not started', `Bonus starts ${STARTS}`, `Starts ${STARTS}. Calls before then don't count.`],
    ['paused', 'Paused', 'Bonus paused', "This bonus is paused, so it can't be claimed right now."],
    ['not_done', `Ends ${ENDS}`, `Bonus ends ${ENDS}`, 'Finish a voice call of 30 seconds or more by Dec 25.'],
    ['ready', 'Ready', 'Bonus ready to claim', 'Done. Claim it below.'],
    ['claimed', '', 'Bonus claimed', 'Added to your balance.'],
    ['queued', 'Queued', 'Bonus queued', 'Pays out as soon as the daily reward budget allows.'],
    [
      'exhausted',
      'Fully claimed',
      'Bonus fully claimed',
      'Everyone this bonus could pay has claimed it, so there is none left.',
    ],
    [
      'limit_reached',
      'Limit reached',
      'Bonus limit reached',
      "You've earned the most this newsletter offers, so this bonus can't be added.",
    ],
    ['ended', 'Ended', 'Bonus ended', `This bonus ended ${ENDS}.`],
    [
      'not_available',
      'Not available',
      'Bonus not available',
      'This bonus is only for the account the newsletter was sent to.',
    ],
  ] as const)('draws the %s state', (state, chipText, ariaLabel, line) => {
    render(<GearPromotionNote gear={voice} promotion={promo(state)} now={IN_WINDOW} />, { wrapper: Wrapper });
    const block = screen.getByTestId('gear-promotion-voice-dec-voice');
    expect(block).toHaveAttribute('data-state', state);
    expect(block).toHaveTextContent('Bonus +250 credits');
    expect(block).toHaveTextContent(line);
    const chip = screen.getByTestId('gear-promotion-chip-dec-voice');
    expect(chip).toHaveAttribute('aria-label', ariaLabel);
    if (chipText) expect(chip).toHaveTextContent(chipText);
  });

  it('falls back to a plain line when the admin wrote no card text', () => {
    render(<GearPromotionNote gear={voice} promotion={promo('not_done', { blurb: null })} now={IN_WINDOW} />, {
      wrapper: Wrapper,
    });
    expect(screen.getByTestId('gear-promotion-voice-dec-voice')).toHaveTextContent(`Use Voice by ${ENDS}.`);
  });

  it('names the claim-by time on a ready bonus once the window has closed', () => {
    render(<GearPromotionNote gear={voice} promotion={promo('ready')} now={IN_GRACE} />, { wrapper: Wrapper });
    expect(screen.getByTestId('gear-promotion-voice-dec-voice')).toHaveTextContent(
      `Done. Claim it below by ${CLAIM_BY}.`
    );
  });

  it('says the claim time ran out once claim-by has passed', () => {
    render(<GearPromotionNote gear={voice} promotion={promo('ended')} now={PAST_CLAIM_BY} />, { wrapper: Wrapper });
    expect(screen.getByTestId('gear-promotion-voice-dec-voice')).toHaveTextContent(
      `The time to claim this bonus ended ${CLAIM_BY}.`
    );
  });
});

describe('GearPromotionBanner', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(IN_GRACE);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('names the bonus and what to do while it is active, in the success colour', () => {
    render(<GearPromotionBanner gear={voice} promotion={promo('not_done')} />, { wrapper: Wrapper });
    const banner = screen.getByTestId('gears-promotion-banner');
    expect(banner).toHaveAttribute('role', 'status');
    expect(banner).toHaveTextContent('Newsletter bonus: +250 credits for Voice');
    expect(banner).toHaveTextContent(
      'Finish a voice call of 30 seconds or more by Dec 25, then claim it on the Voice card.'
    );
    expect(banner.className).toMatch(/colorSuccess/);
  });

  it('turns neutral for a bonus the user can no longer earn', () => {
    render(<GearPromotionBanner gear={voice} promotion={promo('ended')} />, { wrapper: Wrapper });
    const banner = screen.getByTestId('gears-promotion-banner');
    expect(banner).toHaveTextContent('This bonus ended');
    expect(banner.className).toMatch(/colorNeutral/);
  });
});

describe('claimCredits', () => {
  it('adds every ready bonus to a claimable gear and skips the rest', () => {
    const gear: GearStatus = {
      ...voice,
      claimable: true,
      promotions: [
        promo('ready'),
        promo('ready', { key: 'b', credits: 100 }),
        promo('not_done', { key: 'c', credits: 999 }),
      ],
    };
    expect(claimCredits(gear)).toBe(600);
    expect(claimCredits({ ...gear, claimable: false })).toBe(350);
    expect(claimCredits({ ...voice, promotions: [promo('queued')] })).toBe(0);
  });
});

describe('findPromotion', () => {
  it('finds the linked bonus on whichever gear carries it', () => {
    const gears = [voice, { ...voice, key: 'image', promotions: [promo('ready', { key: 'img' })] } as GearStatus];
    expect(findPromotion(gears, 'img')?.gear.key).toBe('image');
    expect(findPromotion(gears, 'nope')).toBeUndefined();
    expect(findPromotion(gears, undefined)).toBeUndefined();
  });
});
