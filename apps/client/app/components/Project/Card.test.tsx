import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import type { IProjectDocument } from '@bike4mind/common';
import ProjectCard from './Card';

const navigate = vi.hoisted(() => vi.fn());
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => navigate }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (_key: string, fallback?: string) => fallback ?? '' }),
}));
vi.mock('@client/app/contexts/UserContext', () => ({ useUser: () => ({ currentUser: { id: 'user_1' } }) }));
vi.mock('@client/app/hooks/data/user', () => ({ useGetUser: () => ({ data: { name: 'Owner' } }) }));
vi.mock('@client/app/hooks/data/projects', () => ({
  useDeleteProject: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));
vi.mock('@client/app/hooks/useConfirmation', () => ({ useConfirmation: () => vi.fn() }));
vi.mock('./EditModal', () => ({ default: () => null }));

const appTheme = extendTheme({ ...getThemeConfig() });
const TestWrapper = ({ children }: { children: ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

const project = (name: string) =>
  ({
    id: `p_${name}`,
    name,
    description: 'd',
    userId: 'user_1',
    updatedAt: new Date(),
    sessionIds: [],
    fileIds: [],
    users: [],
  }) as unknown as IProjectDocument;

describe('ProjectCard title', () => {
  it('clamps to two lines instead of one, and exposes the full name as a title attribute', () => {
    render(<ProjectCard project={project('Riverbend Grants Q4')} />, { wrapper: TestWrapper });

    const name = screen.getByTestId('project-card-name');
    expect(name).toHaveTextContent('Riverbend Grants Q4');
    expect(name).toHaveAttribute('title', 'Riverbend Grants Q4');
    const style = getComputedStyle(name);
    expect(style.whiteSpace).not.toBe('nowrap');
    expect(style.webkitLineClamp || style.getPropertyValue('-webkit-line-clamp')).toBe('2');
  });
});

describe('ProjectCard keyboard access', () => {
  beforeEach(() => navigate.mockClear());

  it('exposes the project name as a focusable link that opens the project on Enter', () => {
    render(<ProjectCard project={project('Alpha')} />, { wrapper: TestWrapper });

    const name = screen.getByTestId('project-card-name');
    expect(name).toHaveAttribute('role', 'link');
    expect(name).toHaveAttribute('tabindex', '0');

    act(() => name.focus());
    expect(name).toHaveFocus();
    fireEvent.keyDown(name, { key: 'Enter' });
    expect(navigate).toHaveBeenCalledWith({ to: '/projects/p_Alpha' });
  });

  it('ignores keys other than Enter on the name', () => {
    render(<ProjectCard project={project('Alpha')} />, { wrapper: TestWrapper });

    fireEvent.keyDown(screen.getByTestId('project-card-name'), { key: 'a' });
    expect(navigate).not.toHaveBeenCalled();
  });

  it('names the actions menu button and keeps it in the tab order', () => {
    render(<ProjectCard project={project('Alpha')} />, { wrapper: TestWrapper });

    const menuBtn = screen.getByTestId('project-card-menu-btn');
    expect(menuBtn).toHaveAccessibleName('Project actions');
    expect(getComputedStyle(menuBtn).visibility).not.toBe('hidden');
    act(() => menuBtn.focus());
    expect(menuBtn).toHaveFocus();
  });

  it('does not open the project when the actions menu button is clicked', () => {
    render(<ProjectCard project={project('Alpha')} />, { wrapper: TestWrapper });

    fireEvent.click(screen.getByTestId('project-card-menu-btn'));
    expect(navigate).not.toHaveBeenCalled();
  });
});
