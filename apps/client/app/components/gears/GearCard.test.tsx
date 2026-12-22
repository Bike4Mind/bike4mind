import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import type { GearStatus } from '@client/app/hooks/useGearsStatus';
import { GearCard } from './GearCard';

vi.mock('@client/app/hooks/useIsMobile', () => ({ useIsMobile: () => false }));

const appTheme = extendTheme({ ...getThemeConfig() });
const Wrapper = ({ children }: { children: React.ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

const gear = {
  key: 'projects',
  kind: 'detect',
  unlocked: true,
  claimable: true,
  credits: 250,
  title: 'Projects',
  tagline: 'Organize',
  intro: 'Group your work.',
  cta: 'Open projects',
  ctaAction: 'navigate:/projects',
} as GearStatus;

describe('GearCard', () => {
  const onActivate = vi.fn();
  const onClaim = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('tells the voice card on the Gears page that a finished call can take a few minutes to count', () => {
    const voice = { ...gear, key: 'voice', unlocked: false, claimable: false } as GearStatus;
    const { rerender } = render(
      <GearCard gear={voice} ctaLabel="Learn more" onActivate={onActivate} onClaim={onClaim} />,
      {
        wrapper: Wrapper,
      }
    );

    expect(screen.getByTestId('gear-voice-delay-note').textContent).toBe(
      'Just finished a call? It can take a few minutes to count here.'
    );

    rerender(<GearCard gear={voice} ctaLabel="Learn more" onActivate={onActivate} />);
    expect(screen.queryByTestId('gear-voice-delay-note')).toBeNull();
    rerender(<GearCard gear={gear} ctaLabel="Learn more" onActivate={onActivate} onClaim={onClaim} />);
    expect(screen.queryByTestId('gear-voice-delay-note')).toBeNull();
  });

  it('falls through to the card when there is no onClaim', async () => {
    render(<GearCard gear={gear} ctaLabel="Learn more" onActivate={onActivate} />, { wrapper: Wrapper });

    await userEvent.click(screen.getByTestId('gear-reward-projects'));

    expect(onActivate).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('gear-claim-projects')).toBeNull();
  });

  it('claims from the chip without activating the card when onClaim is given', async () => {
    render(<GearCard gear={gear} ctaLabel="Learn more" onActivate={onActivate} onClaim={onClaim} />, {
      wrapper: Wrapper,
    });

    await userEvent.click(within(screen.getByTestId('gear-reward-projects')).getByRole('button'));

    expect(onClaim).toHaveBeenCalledTimes(1);
    expect(onActivate).not.toHaveBeenCalled();
  });

  it('shows the email-verification message for an unverified pending gear', () => {
    const pending = { ...gear, claimable: undefined, rewardPending: true, pendingReason: 'unverified' } as GearStatus;
    render(<GearCard gear={pending} ctaLabel="Learn more" onActivate={onActivate} onClaim={onClaim} />, {
      wrapper: Wrapper,
    });
    expect(screen.getByTestId('gear-pending-note-projects')).toHaveTextContent('Verify your email');
  });

  it('shows the account-age message for a too-new pending gear', () => {
    const pending = { ...gear, claimable: undefined, rewardPending: true, pendingReason: 'too_new' } as GearStatus;
    render(<GearCard gear={pending} ctaLabel="Learn more" onActivate={onActivate} onClaim={onClaim} />, {
      wrapper: Wrapper,
    });
    expect(screen.getByTestId('gear-pending-note-projects')).toHaveTextContent('7 days old');
  });

  // The soft orange is about 2:1 on a white card. jsdom lower-cases the custom property names it reports.
  describe('pending reward ink', () => {
    const pending = { ...gear, claimable: undefined, rewardPending: true, pendingReason: 'unverified' } as GearStatus;
    const renderIn = (mode: 'light' | 'dark') =>
      render(
        <CssVarsProvider theme={appTheme} defaultMode={mode} modeStorageKey={`gear-card-test-${mode}`}>
          <GearCard gear={pending} ctaLabel="Learn more" onActivate={onActivate} onClaim={onClaim} />
        </CssVarsProvider>
      );

    it('sets the note in warning.plainColor and the amount in warning 600 in light mode', () => {
      renderIn('light');
      expect(getComputedStyle(screen.getByTestId('gear-pending-note-projects')).color).toBe(
        'var(--joy-palette-warning-plaincolor)'
      );
      expect(getComputedStyle(screen.getByTestId('gear-pending-projects')).color).toBe(
        'var(--joy-palette-warning-600)'
      );
    });

    it('sets the amount in warning.plainColor in dark mode', () => {
      renderIn('dark');
      expect(getComputedStyle(screen.getByTestId('gear-pending-projects')).color).toBe(
        'var(--joy-palette-warning-plaincolor)'
      );
    });
  });

  it('shows the artifact-view message for a reward_check pending gear', () => {
    const pending = {
      ...gear,
      claimable: undefined,
      rewardPending: true,
      pendingReason: 'reward_check',
    } as GearStatus;
    render(<GearCard gear={pending} ctaLabel="Learn more" onActivate={onActivate} onClaim={onClaim} />, {
      wrapper: Wrapper,
    });
    expect(screen.getByTestId('gear-pending-note-projects')).toHaveTextContent('artifact link');
  });

  it('shows the unavailable message for a gear the account is refused', () => {
    const pending = { ...gear, claimable: undefined, rewardPending: true, pendingReason: 'unavailable' } as GearStatus;
    render(<GearCard gear={pending} ctaLabel="Learn more" onActivate={onActivate} onClaim={onClaim} />, {
      wrapper: Wrapper,
    });
    expect(screen.getByTestId('gear-pending-note-projects')).toHaveTextContent(
      "This reward isn't available for your account."
    );
  });

  describe('campaign bonuses', () => {
    const bonus = (key: string, state: 'ready' | 'not_done' | 'claimed', credits = 250) => ({
      key,
      credits,
      state,
      startsAt: '2026-12-01T12:00:00.000Z',
      endsAt: '2026-12-25T12:00:00.000Z',
      claimBy: '2027-01-01T12:00:00.000Z',
      title: null,
      blurb: 'Finish a voice call of 30 seconds or more by Dec 25.',
    });

    it('stacks two bonuses as separate blocks, in status order, with one button claiming all that is ready', async () => {
      const stacked = { ...gear, promotions: [bonus('a', 'ready'), bonus('b', 'ready', 100)] } as GearStatus;
      render(<GearCard gear={stacked} ctaLabel="Learn more" onActivate={onActivate} onClaim={onClaim} />, {
        wrapper: Wrapper,
      });

      const blocks = screen.getAllByTestId(/^gear-promotion-projects-/);
      expect(blocks.map(b => b.dataset.testid)).toEqual(['gear-promotion-projects-a', 'gear-promotion-projects-b']);
      expect(screen.getAllByTestId(/^gear-claim-/)).toHaveLength(1);
      await userEvent.click(screen.getByTestId('gear-claim-projects'));
      expect(screen.getByTestId('gear-claim-projects')).toHaveTextContent('Claim 600 credits');
      expect(onClaim).toHaveBeenCalledTimes(1);
      expect(onActivate).not.toHaveBeenCalled();
    });

    it('counts only the ready bonus when the stack is mixed, and offers no button when nothing is ready', () => {
      const mixed = {
        ...gear,
        claimable: false,
        claimed: true,
        promotions: [bonus('a', 'ready'), bonus('b', 'claimed', 100)],
      } as GearStatus;
      const { rerender } = render(
        <GearCard gear={mixed} ctaLabel="Learn more" onActivate={onActivate} onClaim={onClaim} />,
        { wrapper: Wrapper }
      );
      expect(screen.getByTestId('gear-claim-projects')).toHaveTextContent('Claim 250 credits');

      rerender(
        <GearCard
          gear={{ ...mixed, promotions: [bonus('a', 'not_done'), bonus('b', 'claimed', 100)] }}
          ctaLabel="Learn more"
          onActivate={onActivate}
          onClaim={onClaim}
        />
      );
      expect(screen.queryByTestId('gear-claim-projects')).toBeNull();
      expect(screen.getByTestId('gear-promotion-projects-a')).toBeInTheDocument();
    });

    it('leaves bonuses out of a card that cannot claim (the discovery modal)', () => {
      const withBonus = { ...gear, promotions: [bonus('a', 'ready')] } as GearStatus;
      render(<GearCard gear={withBonus} ctaLabel="Learn more" onActivate={onActivate} />, { wrapper: Wrapper });
      expect(screen.queryByTestId('gear-promotion-projects-a')).toBeNull();
    });
  });
});
