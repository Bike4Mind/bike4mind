import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import SkillsListPage from './index';

vi.mock('@tanstack/react-router', () => ({ useNavigate: () => vi.fn() }));
vi.mock('@client/app/hooks/useDocumentTitle', () => ({ useDocumentTitle: () => undefined }));
vi.mock('@client/app/hooks/data/skills', () => ({
  useGetSkills: () => ({
    data: [{ id: 's1', name: 'summarize', description: 'Sum up a page', argumentHint: '<url>' }],
    isLoading: false,
  }),
  useDeleteSkill: () => ({ mutateAsync: vi.fn() }),
}));
vi.mock('@client/app/components/SkillMarket/MarketStatusBadge', () => ({ default: () => null }));
vi.mock('@client/app/components/organizations/OrganizationLibraryPicker', () => ({ default: () => null }));

const appTheme = extendTheme({ ...getThemeConfig() });
const TestWrapper = ({ children }: { children: ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

describe('Skills list argument hint', () => {
  // A 0.6 fade of the title ink was about 2.7:1 on the card; text.tertiary clears 4.5:1 in both modes.
  it('sets the hint in the tertiary text colour rather than fading the title ink', () => {
    render(<SkillsListPage />, { wrapper: TestWrapper });

    const hint = screen.getByTestId('skill-card-hint-summarize');
    expect(hint).toHaveTextContent('<url>');
    expect(getComputedStyle(hint).color).toBe('var(--joy-palette-text-tertiary)');
    expect(getComputedStyle(hint).opacity).not.toBe('0.6');
  });
});
