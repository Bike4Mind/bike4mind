import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import ProjectAddSessionsModal from './AddSessionsModal';

const sessions = vi.hoisted(() => [
  { id: 'session-a', name: 'Quarterly plan' },
  { id: 'session-b', name: 'Launch notes' },
]);

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@tanstack/react-router', () => ({
  Link: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));
vi.mock('@client/app/hooks/data/sessions', () => ({
  useGetOwnSessions: () => ({
    data: { pages: [{ data: sessions }] },
    hasNextPage: false,
    fetchNextPage: vi.fn(),
    isFetching: false,
  }),
}));
vi.mock('@client/app/hooks/data/projects', () => ({
  useAddSessionsToProject: () => ({ mutate: vi.fn(), isPending: false }),
}));

const theme = extendTheme({ ...getThemeConfig() });
const Wrapper = ({ children }: { children: ReactNode }) => <CssVarsProvider theme={theme}>{children}</CssVarsProvider>;

describe('ProjectAddSessionsModal row checkboxes', () => {
  it('names each row checkbox with its notebook name and toggles through it', () => {
    const onAdd = vi.fn();
    render(<ProjectAddSessionsModal projectId="" onAdd={onAdd} />, { wrapper: Wrapper });
    fireEvent.click(screen.getByTestId('project-add-notebooks-btn'));

    const plan = screen.getByRole('checkbox', { name: 'Quarterly plan' }) as HTMLInputElement;
    expect(screen.getByRole('checkbox', { name: 'Launch notes' })).toBeTruthy();
    fireEvent.click(plan);
    expect(plan.checked).toBe(true);
    fireEvent.click(screen.getByTestId('generic-add-items-submit-btn'));
    expect(onAdd).toHaveBeenCalledWith(['session-a']);
  });
});
