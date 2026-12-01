import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import type { DetectionCaseBrief } from '@bike4mind/common';
import { getThemeConfig } from '@client/app/utils/themes';
import type { DetectionCaseAccountRow } from '@client/app/hooks/data/shadowDetections';

vi.mock('@tanstack/react-router', () => ({
  useRouter: () => undefined,
  Link: ({
    to,
    params,
    children,
    ...rest
  }: {
    to: string;
    params: Record<string, string>;
    children: React.ReactNode;
  }) => (
    <a href={to.replace('$userId', params.userId)} {...rest}>
      {children}
    </a>
  ),
}));

import { DetectionCaseBriefSection, caseBriefReason, recommendationText } from './DetectionCaseBrief';

const appTheme = extendTheme({ ...getThemeConfig() });
const TestWrapper = ({ children }: { children: React.ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

const NAMED = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const PEER = 'bbbbbbbbbbbbbbbbbbbbbbbb';
const NOW = new Date('2026-11-01T12:00:00Z').getTime();

const account = (over: Partial<DetectionCaseAccountRow>): DetectionCaseAccountRow => ({
  userId: NAMED,
  status: 'active',
  maskedEmail: 'ho***@mailinator.com',
  email: 'hovibo1043@mailinator.com',
  username: 'hovibo',
  signedUpAt: '2026-11-01T11:00:00.000Z',
  spent30d: 1831.4,
  grantCredits: 2000,
  balance: 0,
  activeApiKeys: 2,
  shape: {
    randomPlusTag: false,
    dottedGmail: false,
    disposableDomain: true,
    aliasDomain: false,
    generatedLocalPart: false,
    keyboardMashUsername: false,
  },
  ...over,
});

const brief: DetectionCaseBrief = {
  conclusion: 'likely_abuse',
  headline: '2 accounts on one device; disposable email domain (mailinator.com) on 2 accounts',
  reasons: [
    { key: 'shared_device', text: '2 accounts signed in from the same device' },
    { key: 'disposable_domain', text: 'Disposable email domain (mailinator.com) on 2 accounts' },
  ],
  members: [
    { userId: NAMED, role: 'named', gapMinutes: 4, sharesDevice: true },
    { userId: PEER, role: 'peer', gapMinutes: 4, sharesDevice: true },
  ],
  recommendedVerdict: 'confirmed_abuse',
  recommendedAction: { kind: 'block_domain', domain: 'mailinator.com', userIds: [NAMED, PEER] },
};

const accounts = new Map([
  [NAMED, account({})],
  [PEER, account({ userId: PEER, email: null, maskedEmail: 'me***@mailinator.com', status: 'suspended', spent30d: 0 })],
]);

describe('DetectionCaseBriefSection', () => {
  it('shows the conclusion, the reasons as bullets and the recommendation', () => {
    render(<DetectionCaseBriefSection brief={brief} accounts={accounts} now={NOW} />, { wrapper: TestWrapper });
    const section = screen.getByTestId('detection-case-brief');
    expect(within(section).getByTestId('detection-case-brief-conclusion').textContent).toBe('Likely abuse');
    const bullets = within(section).getByTestId('detection-case-brief-reasons');
    expect(
      within(bullets)
        .getAllByRole('listitem')
        .map(item => item.textContent)
    ).toEqual(['2 accounts signed in from the same device', 'Disposable email domain (mailinator.com) on 2 accounts']);
    expect(within(section).getByTestId('detection-case-brief-recommendation').textContent).toBe(
      'Recommended: Confirmed abuse -> block mailinator.com and suspend its 2 accounts'
    );
  });

  it('lists every account in the case, peers included, linked to its user page', () => {
    render(<DetectionCaseBriefSection brief={brief} accounts={accounts} now={NOW} />, { wrapper: TestWrapper });
    const named = screen.getByTestId(`detection-case-brief-account-${NAMED}`);
    expect(within(named).getByTestId(`detection-case-brief-user-link-${NAMED}`).getAttribute('href')).toBe(
      `/admin/users/${NAMED}`
    );
    expect(named.textContent).toContain('hovibo1043@mailinator.com');
    expect(named.textContent).toContain('Shared device');
    expect(within(named).getByTestId(`detection-case-brief-spent-${NAMED}`).textContent).toBe('1,831 of 2,000');

    const peer = screen.getByTestId(`detection-case-brief-account-${PEER}`);
    expect(peer.textContent).toContain('me***@mailinator.com');
    expect(peer.textContent).toContain('Same IP, same window');
    expect(peer.textContent).toContain('Suspended');
  });

  it('shows the user id and dashes for an account without facts', () => {
    render(<DetectionCaseBriefSection brief={brief} accounts={new Map()} now={NOW} />, { wrapper: TestWrapper });
    expect(screen.getByTestId(`detection-case-brief-account-${NAMED}`).textContent).toContain(NAMED);
  });
});

describe('recommendationText', () => {
  it('names the verdict and the suspension', () => {
    expect(recommendationText({ ...brief, recommendedAction: { kind: 'suspend', userIds: [NAMED] } })).toBe(
      'Recommended: Confirmed abuse -> suspend 1 account'
    );
  });

  it('says there is nothing to do on the accounts for a legitimate case', () => {
    expect(
      recommendationText({
        ...brief,
        conclusion: 'likely_legitimate',
        recommendedVerdict: 'legitimate_human',
        recommendedAction: { kind: 'none' },
      })
    ).toBe('Recommended: Legitimate human -> no account action');
  });
});

describe('caseBriefReason', () => {
  it('builds a reason from the conclusion and the bullets, within the shared maximum', () => {
    expect(caseBriefReason(brief)).toEqual({
      preset: null,
      note: 'Case brief: Likely abuse. 2 accounts signed in from the same device; Disposable email domain (mailinator.com) on 2 accounts.',
    });
    const long = { ...brief, reasons: Array.from({ length: 40 }, () => brief.reasons[1]) };
    expect(caseBriefReason(long).note.length).toBe(500);
  });
});
