import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { LIKELY_ABUSE_BRIEF_REASON_PREFIX, type DetectionCaseBrief } from '@bike4mind/common';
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

import {
  CONCLUSION_DISPLAY,
  DetectionCaseBriefSection,
  PREFILL_REASON_MAX_LENGTH,
  caseBriefReason,
  recommendationText,
  suggestionText,
} from './DetectionCaseBrief';

const appTheme = extendTheme({ ...getThemeConfig() });
const TestWrapper = ({ children }: { children: React.ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

const NAMED = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const PEER = 'bbbbbbbbbbbbbbbbbbbbbbbb';
const NOW = new Date('2026-11-01T12:00:00Z').getTime();
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const account = (over: Partial<DetectionCaseAccountRow>): DetectionCaseAccountRow => ({
  userId: NAMED,
  status: 'active',
  maskedEmail: 'ho***@mailinator.com',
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
  excludedFromAction: [],
};

const accounts = new Map([
  [NAMED, account({})],
  [PEER, account({ userId: PEER, maskedEmail: 'me***@mailinator.com', status: 'suspended', spent30d: 0 })],
]);

describe('DetectionCaseBriefSection', () => {
  it('shows a case that is only part of a larger one, and who it leaves out', () => {
    const part: DetectionCaseBrief = {
      ...brief,
      headline: 'Part of a 20-account case',
      reasons: [
        { key: 'part_of_larger_case', text: 'This account is in a 20-account case that reads as likely abuse' },
      ],
      recommendedAction: { kind: 'suspend', userIds: [NAMED] },
      excludedFromAction: [{ userId: PEER, reason: 'not_in_qualifying_group' }],
    };
    render(<DetectionCaseBriefSection brief={part} accounts={accounts} now={NOW} />, { wrapper: TestWrapper });
    expect(screen.getByTestId('detection-case-brief-reason-part_of_larger_case').textContent).toBe(
      'This account is in a 20-account case that reads as likely abuse'
    );
    expect(screen.getByText(/not among the accounts this conclusion rests on/)).toBeTruthy();
  });

  it('shows the throwaway-domain lines, the suspension of the whole group and who is left out', () => {
    const campaign: DetectionCaseBrief = {
      ...brief,
      reasons: [
        { key: 'throwaway_domain_group', text: '20 accounts on one throwaway domain (example.test)' },
        { key: 'username_pattern', text: '20 usernames follow the same pattern' },
        { key: 'suspended_for_abuse', text: '7 accounts in this group are already suspended for abuse' },
      ],
      recommendedAction: { kind: 'suspend', userIds: [NAMED] },
      excludedFromAction: [{ userId: PEER, reason: 'not_on_throwaway_domain' }],
    };
    render(<DetectionCaseBriefSection brief={campaign} accounts={accounts} now={NOW} />, { wrapper: TestWrapper });
    expect(screen.getByTestId('detection-case-brief-reason-username_pattern').textContent).toBe(
      '20 usernames follow the same pattern'
    );
    expect(screen.getByTestId('detection-case-brief-recommendation').textContent).toBe(
      'Recommended: Confirmed abuse -> suspend 1 of 2 active accounts'
    );
    expect(screen.getByTestId(`detection-case-brief-excluded-${PEER}`).textContent).toContain(
      'Not on the throwaway domain'
    );
  });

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
    expect(named.textContent).toContain('ho***@mailinator.com');
    expect(named.textContent).toContain('Shared device');
    const spent = within(named).getByTestId(`detection-case-brief-spent-${NAMED}`);
    expect(within(spent).getByText('1,831')).toBeTruthy();
    expect(within(spent).getByText('of 2,000')).toBeTruthy();
    expect(within(named).getByTestId(`detection-case-brief-gap-${NAMED}`).textContent).toBe('+4 min');

    const peer = screen.getByTestId(`detection-case-brief-account-${PEER}`);
    expect(peer.textContent).toContain('me***@mailinator.com');
    expect(peer.textContent).toContain('Same IP, same window');
    expect(peer.textContent).toContain('Suspended');
  });

  it('shows the whole masked address, username and key count, with no gap or keys column', () => {
    render(<DetectionCaseBriefSection brief={brief} accounts={accounts} now={NOW} />, { wrapper: TestWrapper });
    const link = screen.getByTestId(`detection-case-brief-user-link-${NAMED}`);
    expect(link.getAttribute('title')).toBe('ho***@mailinator.com');
    const headers = within(screen.getByTestId('detection-case-brief-accounts'))
      .getAllByRole('columnheader')
      .map(header => header.textContent);
    expect(headers).toEqual(['Account', 'Signed up', 'Spent 30d', 'Status']);
    const domain = screen.getByTestId(`detection-case-brief-domain-${NAMED}`);
    expect(domain.textContent).toBe('@mailinator.com');
    expect(domain.previousElementSibling?.textContent).toBe('ho***');
    expect(screen.getByTestId(`detection-case-brief-keys-${NAMED}`).textContent).toBe('2 API keys');
    expect(screen.getByTestId(`detection-case-brief-shared-device-${NAMED}`).textContent).toBe('Shared device');
  });

  // jsdom has no layout, so this pins the styles that let the address wrap; the 390px fit is checked in a browser.
  it('lets a long masked address wrap before the @ and inside the domain instead of clipping', () => {
    const long = new Map(accounts).set(NAMED, account({ maskedEmail: 'a***@mailinator.com' }));
    render(<DetectionCaseBriefSection brief={brief} accounts={long} now={NOW} />, { wrapper: TestWrapper });
    const domain = screen.getByTestId(`detection-case-brief-domain-${NAMED}`);
    expect(domain.textContent).toBe('@mailinator.com');
    const address = getComputedStyle(domain.parentElement as HTMLElement);
    expect(address.flexWrap).toBe('wrap');
    expect(address.whiteSpace).not.toBe('nowrap');
    expect(getComputedStyle(domain).overflowWrap).toBe('anywhere');
    expect(getComputedStyle(domain).minWidth).toBe('0px');
    expect(getComputedStyle(domain).flexShrink).not.toBe('0');
  });

  // jsdom cannot measure the 80px cell, so this pins the styles that cut these strings there.
  it('never clips the signed-up time, whatever its length', () => {
    const rows = [
      { userId: NAMED, age: 5 * MINUTE, text: '5 minutes ago' },
      { userId: PEER, age: 12 * MINUTE, text: '12 minutes ago' },
      { userId: 'cccccccccccccccccccccccc', age: 23 * HOUR, text: '23 hours ago' },
      { userId: 'dddddddddddddddddddddddd', age: 7 * 30 * DAY, text: '7 months ago' },
    ];
    render(
      <DetectionCaseBriefSection
        brief={{
          ...brief,
          members: rows.map(({ userId }) => ({ userId, role: 'named', gapMinutes: 4, sharesDevice: true })),
        }}
        accounts={
          new Map(
            rows.map(({ userId, age }) => [userId, account({ userId, signedUpAt: new Date(NOW - age).toISOString() })])
          )
        }
        now={NOW}
      />,
      { wrapper: TestWrapper }
    );
    for (const { userId, text } of rows) {
      const time = within(screen.getByTestId(`detection-case-brief-account-${userId}`)).getByText(text);
      expect(time.tagName).toBe('TIME');
      const style = getComputedStyle(time);
      expect(style.whiteSpace).not.toBe('nowrap');
      expect(style.textOverflow).not.toBe('ellipsis');
      expect(style.wordBreak).not.toBe('break-all');
      expect(time.closest('td')?.hasAttribute('data-cell-wrap')).toBe(true);
    }
  });

  it('renders the reasons as a bulleted list', () => {
    render(<DetectionCaseBriefSection brief={brief} accounts={accounts} now={NOW} />, { wrapper: TestWrapper });
    expect(screen.getByTestId('detection-case-brief-reasons').tagName).toBe('UL');
  });

  it('shows the user id and dashes for an account without facts', () => {
    render(<DetectionCaseBriefSection brief={brief} accounts={new Map()} now={NOW} />, { wrapper: TestWrapper });
    expect(screen.getByTestId(`detection-case-brief-account-${NAMED}`).textContent).toContain(NAMED);
  });

  it("shows the case's usage above the reasons only when the brief carries it", () => {
    const { unmount } = render(<DetectionCaseBriefSection brief={brief} accounts={accounts} now={NOW} />, {
      wrapper: TestWrapper,
    });
    expect(screen.queryByTestId('detection-case-usage')).not.toBeInTheDocument();
    unmount();

    const usage = {
      credits: 40,
      accountsWithUsage: 1,
      accountsUsed24h: 1,
      atRisk: { credits: 60, activeAccounts: 1, workingKeys: 1 },
      firstUsageAt: new Date(NOW - HOUR),
      lastUsageAt: new Date(NOW - HOUR),
      models: [{ model: 'model-a', credits: 40, events: 2 }],
      otherCredits: 0,
      partial: false,
    };
    render(<DetectionCaseBriefSection brief={{ ...brief, usage }} accounts={accounts} now={NOW} />, {
      wrapper: TestWrapper,
    });
    const section = screen.getByTestId('detection-case-usage');
    expect(section.compareDocumentPosition(screen.getByTestId('detection-case-brief-reasons'))).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING
    );
    expect(screen.getByTestId('detection-case-usage-model-model-a')).toHaveTextContent('40 credits, 2 events, 100%');
  });
});

describe('DetectionCaseBriefSection: active accounts left out of the action', () => {
  const LEFT_ON_DEVICE = 'cccccccccccccccccccccccc';
  const LEFT_OFF_DEVICE = 'dddddddddddddddddddddddd';
  const partial: DetectionCaseBrief = {
    ...brief,
    members: [
      ...brief.members,
      { userId: LEFT_ON_DEVICE, role: 'named', gapMinutes: 5, sharesDevice: true },
      { userId: LEFT_OFF_DEVICE, role: 'peer', gapMinutes: 6, sharesDevice: false },
    ],
    recommendedAction: { kind: 'suspend', userIds: [NAMED] },
    excludedFromAction: [
      { userId: LEFT_ON_DEVICE, reason: 'no_own_evidence' },
      { userId: LEFT_OFF_DEVICE, reason: 'not_device_linked' },
    ],
  };
  const partialAccounts = new Map([
    ...accounts,
    [LEFT_ON_DEVICE, account({ userId: LEFT_ON_DEVICE, maskedEmail: 'pe***@gmail.com' })],
  ]);

  it('counts the action against every active account', () => {
    render(<DetectionCaseBriefSection brief={partial} accounts={partialAccounts} now={NOW} />, {
      wrapper: TestWrapper,
    });
    expect(screen.getByTestId('detection-case-brief-recommendation').textContent).toBe(
      'Recommended: Confirmed abuse -> suspend 1 of 3 active accounts'
    );
  });

  it('lists each left-out account with its reason, linked to its user page', () => {
    render(<DetectionCaseBriefSection brief={partial} accounts={partialAccounts} now={NOW} />, {
      wrapper: TestWrapper,
    });
    const excluded = screen.getByTestId('detection-case-brief-excluded');
    expect(excluded.textContent).toContain('Left out of the recommendation (2 accounts still active)');
    expect(screen.getByTestId(`detection-case-brief-excluded-${LEFT_ON_DEVICE}`).textContent).toBe(
      'pe***@gmail.com - On the shared device, but no farming marker of its own and its grant is not drained'
    );
    expect(screen.getByTestId(`detection-case-brief-excluded-${LEFT_OFF_DEVICE}`).textContent).toBe(
      `${LEFT_OFF_DEVICE} - Not on the shared device; in this case by signup network or timing only`
    );
    expect(screen.getByTestId(`detection-case-brief-excluded-link-${LEFT_ON_DEVICE}`).getAttribute('href')).toBe(
      `/admin/users/${LEFT_ON_DEVICE}`
    );
  });

  it('shows no list when the action covers every active account', () => {
    render(<DetectionCaseBriefSection brief={brief} accounts={accounts} now={NOW} />, { wrapper: TestWrapper });
    expect(screen.queryByTestId('detection-case-brief-excluded')).toBeNull();
  });
});

describe('recommendationText', () => {
  it('names the verdict and the suspension', () => {
    expect(recommendationText({ ...brief, recommendedAction: { kind: 'suspend', userIds: [NAMED] } })).toBe(
      'Recommended: Confirmed abuse -> suspend 1 account'
    );
  });

  it('counts a domain block against the active accounts it leaves out', () => {
    expect(recommendationText({ ...brief, excludedFromAction: [{ userId: 'x', reason: 'not_device_linked' }] })).toBe(
      'Recommended: Confirmed abuse -> block mailinator.com and suspend 2 of 3 active accounts'
    );
  });

  it('says active accounts remain when no account is named for action', () => {
    expect(
      recommendationText({
        ...brief,
        recommendedAction: { kind: 'none' },
        excludedFromAction: [{ userId: 'x', reason: 'not_device_linked' }],
      })
    ).toBe('Recommended: Confirmed abuse -> no account action; 1 account still active');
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

describe('suggestionText', () => {
  const undecided = { ...brief, conclusion: 'needs_review' as const, recommendedVerdict: null };

  it.each([
    [1, 'Suggested: check the account before deciding'],
    [3, 'Suggested: check the accounts before deciding'],
  ])('asks for a check when the brief gives no verdict (%d account(s))', (accountCount, text) => {
    expect(suggestionText(undecided, accountCount)).toBe(text);
  });

  it('names the recommended action', () => {
    expect(suggestionText(brief, 2)).toMatch(/^Suggested: block mailinator\.com and suspend/);
  });

  it('gives the verdict when there is no account action', () => {
    const none = { ...brief, recommendedAction: { kind: 'none' as const } };
    expect(suggestionText(none, 2)).toMatch(/^Suggested: mark as confirmed abuse, no account action/);
    expect(suggestionText({ ...none, recommendedVerdict: 'legitimate_human' }, 1)).toMatch(
      /^Suggested: mark as legitimate, no account action/
    );
  });
});

describe('caseBriefReason', () => {
  // The server reads a suspension with this reason back as one for abuse.
  it('starts a likely-abuse reason with the shared prefix', () => {
    expect(caseBriefReason(brief).note.startsWith(LIKELY_ABUSE_BRIEF_REASON_PREFIX)).toBe(true);
  });

  it('builds a reason from the conclusion and the top reasons', () => {
    expect(caseBriefReason(brief)).toEqual({
      preset: null,
      note: 'Case brief: Likely abuse. 2 accounts signed in from the same device; Disposable email domain (mailinator.com) on 2 accounts.',
    });
  });

  it('keeps at most three reasons and stays compact', () => {
    const many = {
      ...brief,
      reasons: [
        { key: 'shared_device' as const, text: 'Shared device' },
        { key: 'random_plus_tags' as const, text: 'Random plus-tag on 2 accounts' },
        { key: 'close_signups' as const, text: 'Signed up 2 minutes apart' },
        { key: 'little_spend' as const, text: 'Little spend' },
      ],
    };
    expect(caseBriefReason(many).note).toBe(
      'Case brief: Likely abuse. Shared device; Random plus-tag on 2 accounts; Signed up 2 minutes apart.'
    );
    const long = {
      ...brief,
      reasons: Array.from({ length: 3 }, () => ({ ...brief.reasons[1], text: 'x'.repeat(90) })),
    };
    expect(caseBriefReason(long).note.length).toBeLessThanOrEqual(PREFILL_REASON_MAX_LENGTH);
    expect(caseBriefReason(long).note).toBe(`Case brief: Likely abuse. ${'x'.repeat(90)}.`);
  });
});

describe('CONCLUSION_DISPLAY', () => {
  it('labels every conclusion in the same "Likely ..." / "Needs review" register', () => {
    expect(Object.values(CONCLUSION_DISPLAY).map(display => display.label)).toEqual([
      'Likely abuse',
      'Likely legitimate',
      'Needs review',
    ]);
  });
});
