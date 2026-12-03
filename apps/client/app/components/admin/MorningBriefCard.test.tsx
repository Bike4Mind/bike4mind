import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
const { query, user } = vi.hoisted(() => ({
  query: vi.fn(),
  user: { current: { isAdmin: true } as Record<string, unknown> },
}));
vi.mock('@tanstack/react-query', () => ({ useQuery: query }));
vi.mock('@client/app/contexts/ApiContext', () => ({ api: { get: vi.fn() } }));
vi.mock('@client/app/contexts/UserContext', () => ({ useUser: () => ({ currentUser: user.current }) }));
import { MorningBriefCard } from './MorningBriefCard';
const theme = extendTheme({ ...getThemeConfig() });
const wrapper = ({ children }: { children: React.ReactNode }) => (
  <CssVarsProvider theme={theme}>{children}</CssVarsProvider>
);

describe('MorningBriefCard', () => {
  it('shows latest persisted plain facts and manual links without a model summary', () => {
    query.mockReturnValue({
      data: {
        brief: {
          day: '2026-11-12',
          environment: 'dev',
          delivery: 'sent',
          facts: 'Feedback: 3',
          summary: null,
          needsHuman: [{ label: 'Review feedback', href: '/admin?tab=2' }],
        },
      },
    });
    render(<MorningBriefCard />, { wrapper });
    expect(screen.getByTestId('morning-brief-facts')).toHaveTextContent('Feedback: 3');
    expect(screen.getByTestId('morning-brief-human-link')).toHaveAttribute('href', '/admin?tab=2');
    expect(screen.queryByText(/AI summary/)).not.toBeInTheDocument();
  });
  it('renders nothing when no brief has been generated', () => {
    query.mockReturnValue({ data: { brief: null } });
    const { container } = render(<MorningBriefCard />, { wrapper });
    expect(container).toBeEmptyDOMElement();
  });
  it('never requests the brief for a delegated admin', () => {
    user.current = { isAdmin: false, adminPermissions: ['support:read'] };
    query.mockReturnValue({ data: undefined });
    const { container } = render(<MorningBriefCard />, { wrapper });
    expect(container).toBeEmptyDOMElement();
    expect(query).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: false }));
    user.current = { isAdmin: true };
  });
});
