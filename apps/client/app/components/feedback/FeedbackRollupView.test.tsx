import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import type { FeedbackRollupResponse } from '@bike4mind/common';

vi.mock('@client/app/contexts/ApiContext', () => ({ getAxiosErrorStatus: () => undefined }));

const useFeedbackRollup = vi.fn();
vi.mock('@client/app/hooks/data/feedback', () => ({
  useFeedbackRollup: (...args: unknown[]) => useFeedbackRollup(...args),
}));

import FeedbackRollupView from './FeedbackRollupView';

const appTheme = extendTheme({ ...getThemeConfig() });
const TestWrapper = ({ children }: { children: React.ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

const bounds = { from: '2026-08-01T00:00:00.000Z', to: '2026-08-31T00:00:00.000Z' };
const empty = { buckets: [], truncated: false };

const emptyRollup: FeedbackRollupResponse = {
  ...bounds,
  total: 0,
  topN: 25,
  textRetentionDays: 90,
  textAvailability: { stored: 0, expired: 0 },
  buckets: { sessionId: empty, questId: empty, subject: empty, status: empty, tags: empty },
};

describe('FeedbackRollupView', () => {
  // Neither host (the rollup route or the inbox tab) offers a range control, so the empty
  // state must not ask the user to change one.
  it('does not ask for a wider range when the window is empty', () => {
    useFeedbackRollup.mockReturnValue({ data: emptyRollup, isPending: false, isError: false, error: null });
    render(<FeedbackRollupView {...bounds} />, { wrapper: TestWrapper });

    const emptyState = screen.getByTestId('rollup-empty-state');
    expect(emptyState).toHaveTextContent('Nothing you filed falls between these dates.');
    expect(emptyState).not.toHaveTextContent(/wider range/i);
  });
});
