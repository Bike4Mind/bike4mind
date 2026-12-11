import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import type { DetectionCaseBrief } from '@bike4mind/common';
import { getThemeConfig } from '@client/app/utils/themes';

const currentUser = vi.hoisted(() => ({ value: { isAdmin: true, adminPermissions: [] as string[] } }));
vi.mock('@client/app/contexts/UserContext', () => ({ useUser: () => ({ currentUser: currentUser.value }) }));

const dialogProps = vi.hoisted(() => ({ last: null as Record<string, unknown> | null }));
vi.mock('./Users/List/UsersBulkActionDialog', () => ({
  UsersBulkActionDialog: (props: Record<string, unknown> & { onDone: (o: unknown) => void }) => {
    dialogProps.last = props;
    return (
      <button
        data-testid="bulk-dialog-stub-confirm"
        onClick={() => props.onDone({ reason: 'typed reason', pending: false })}
      />
    );
  },
}));

import {
  CaseBriefActionButton,
  CaseBriefActionDialog,
  caseBriefAccountAction,
  caseBriefActionLabel,
} from './DetectionCaseBriefAction';

const appTheme = extendTheme({ ...getThemeConfig() });
const TestWrapper = ({ children }: { children: React.ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

const A = 'a'.repeat(24);
const B = 'b'.repeat(24);

const brief = (over: Partial<DetectionCaseBrief> = {}): DetectionCaseBrief =>
  ({
    conclusion: 'likely_abuse',
    headline: 'Two accounts on one device',
    reasons: [{ key: 'shared_device', text: '2 accounts signed in from the same device' }],
    members: [
      { userId: A, role: 'named', gapMinutes: 3, sharesDevice: true },
      { userId: B, role: 'peer', gapMinutes: 3, sharesDevice: true },
    ],
    recommendedVerdict: 'confirmed_abuse',
    recommendedAction: { kind: 'suspend', userIds: [A, B] },
    excludedFromAction: [],
    ...over,
  }) as DetectionCaseBrief;

const REASON = { preset: null, note: 'Case brief: Likely abuse.' };

beforeEach(() => {
  currentUser.value = { isAdmin: true, adminPermissions: [] };
  dialogProps.last = null;
});

describe('caseBriefAccountAction', () => {
  it('returns the action only when the brief recommends confirming abuse on named accounts', () => {
    expect(caseBriefAccountAction(brief())).toEqual({ kind: 'suspend', userIds: [A, B] });
    expect(
      caseBriefAccountAction(brief({ recommendedAction: { kind: 'none' } } as Partial<DetectionCaseBrief>))
    ).toBeNull();
    expect(
      caseBriefAccountAction(
        brief({ recommendedAction: { kind: 'suspend', userIds: [] } } as Partial<DetectionCaseBrief>)
      )
    ).toBeNull();
    expect(
      caseBriefAccountAction(
        brief({ conclusion: 'needs_review', recommendedVerdict: null } as Partial<DetectionCaseBrief>)
      )
    ).toBeNull();
  });

  it('labels suspend and block-domain actions with their account counts', () => {
    expect(caseBriefActionLabel({ kind: 'suspend', userIds: [A] })).toBe('Confirm abuse and suspend 1 account');
    expect(caseBriefActionLabel({ kind: 'block_domain', domain: 'throwaway.example.test', userIds: [A, B] })).toBe(
      'Confirm abuse, block throwaway.example.test and contain 2 accounts'
    );
  });
});

describe('CaseBriefActionButton', () => {
  it('calls onOpen, and is disabled while the review is saving', () => {
    const onOpen = vi.fn();
    const { rerender } = render(
      <CaseBriefActionButton action={{ kind: 'suspend', userIds: [A, B] }} disabled={false} onOpen={onOpen} />,
      { wrapper: TestWrapper }
    );
    fireEvent.click(screen.getByTestId('detection-case-brief-action-btn'));
    expect(onOpen).toHaveBeenCalledTimes(1);
    rerender(<CaseBriefActionButton action={{ kind: 'suspend', userIds: [A, B] }} disabled onOpen={onOpen} />);
    expect(screen.getByTestId('detection-case-brief-action-btn')).toBeDisabled();
  });

  it('is disabled for an admin without the Contain permissions', () => {
    currentUser.value = { isAdmin: false, adminPermissions: ['users:moderate'] };
    render(
      <CaseBriefActionButton
        action={{ kind: 'block_domain', domain: 'throwaway.example.test', userIds: [A] }}
        disabled={false}
        onOpen={vi.fn()}
      />,
      { wrapper: TestWrapper }
    );
    expect(screen.getByTestId('detection-case-brief-action-btn')).toBeDisabled();
    expect(screen.getByTestId('admin-missing-permission-action')).toHaveAttribute(
      'aria-label',
      expect.stringContaining('credits:adjust')
    );
  });
});

describe('CaseBriefActionDialog', () => {
  it('opens a suspend dry run over the brief accounts with the brief reason, and reports the outcome', () => {
    const onConfirmed = vi.fn();
    render(
      <CaseBriefActionDialog
        action={{ kind: 'suspend', userIds: [A, B] }}
        reason={REASON}
        detectionGrade={{ items: [{ id: 'e'.repeat(24), expectedRevision: 1 }] }}
        onClose={vi.fn()}
        onConfirmed={onConfirmed}
      />,
      { wrapper: TestWrapper }
    );
    expect(dialogProps.last).toMatchObject({
      type: 'suspend',
      target: { kind: 'ids', userIds: [A, B] },
      initialBlockDomains: false,
      initialReason: REASON,
      detectionGrade: { items: [{ id: 'e'.repeat(24), expectedRevision: 1 }] },
    });
    fireEvent.click(screen.getByTestId('bulk-dialog-stub-confirm'));
    expect(onConfirmed).toHaveBeenCalledWith({ reason: 'typed reason', pending: false });
  });

  it('runs Contain with the domain block ticked for a block-domain action', () => {
    render(
      <CaseBriefActionDialog
        action={{ kind: 'block_domain', domain: 'throwaway.example.test', userIds: [A] }}
        reason={REASON}
        onClose={vi.fn()}
        onConfirmed={vi.fn()}
      />,
      { wrapper: TestWrapper }
    );
    expect(dialogProps.last).toMatchObject({ type: 'contain', initialBlockDomains: true });
  });
});
