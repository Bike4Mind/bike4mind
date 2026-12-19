import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import type { GearStatus } from '@client/app/hooks/useGearsStatus';
import type { GearPromotionState, GearPromotionView } from '@client/lib/gears/promotion';
import { claimCredits, findPromotion, GearPromotionBanner, GearPromotionNote } from './gearPromotion';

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
  // Noon UTC, so the date reads Dec 25 in every time zone the suite runs in.
  endsAt: '2026-12-25T12:00:00.000Z',
  title: null,
  blurb: 'Finish a voice call of 30 seconds or more by Dec 25.',
  ...overrides,
});

describe('GearPromotionNote', () => {
  it.each([
    ['not_done', 'Ends Dec 25', 'Bonus ends Dec 25', 'Finish a voice call of 30 seconds or more by Dec 25.'],
    ['ready', 'Ready', 'Bonus ready to claim', 'Done. Claim it below.'],
    ['claimed', '', 'Bonus claimed', 'Added to your balance.'],
    ['queued', 'Queued', 'Bonus queued', 'Pays out as soon as the daily reward budget allows.'],
    ['exhausted', 'Fully claimed', 'Bonus fully claimed', 'This bonus has been fully claimed.'],
    ['limit_reached', 'Limit reached', 'Bonus limit reached', "You've earned the most this newsletter offers."],
    ['ended', 'Ended', 'Bonus ended', 'This bonus ended on Dec 25.'],
    [
      'not_available',
      'Not available',
      'Bonus not available',
      'This bonus is only for the account the newsletter was sent to.',
    ],
  ] as const)('draws the %s state', (state, chipText, ariaLabel, line) => {
    render(<GearPromotionNote gear={voice} promotion={promo(state)} />, { wrapper: Wrapper });
    const block = screen.getByTestId('gear-promotion-voice-dec-voice');
    expect(block).toHaveAttribute('data-state', state);
    expect(block).toHaveTextContent('Bonus +250 credits');
    expect(block).toHaveTextContent(line);
    const chip = screen.getByTestId('gear-promotion-chip-dec-voice');
    expect(chip).toHaveAttribute('aria-label', ariaLabel);
    if (chipText) expect(chip).toHaveTextContent(chipText);
  });

  it('falls back to a plain line when the admin wrote no card text', () => {
    render(<GearPromotionNote gear={voice} promotion={promo('not_done', { blurb: null })} />, { wrapper: Wrapper });
    expect(screen.getByTestId('gear-promotion-voice-dec-voice')).toHaveTextContent('Use Voice by Dec 25.');
  });
});

describe('GearPromotionBanner', () => {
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
    expect(banner).toHaveTextContent('This bonus has ended.');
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
