import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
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

  it('opens the actions menu from the keyboard without opening the project', async () => {
    const user = userEvent.setup();
    render(<ProjectCard project={project('Alpha')} />, { wrapper: TestWrapper });

    await user.tab();
    expect(screen.getByTestId('project-card-name')).toHaveFocus();
    await user.tab();
    expect(screen.getByTestId('project-card-menu-btn')).toHaveFocus();
    await user.keyboard('{Enter}');

    expect(await screen.findByTestId('project-card-menu-edit-item')).toBeInTheDocument();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('leaves only the name focusable when the viewer does not own the project', () => {
    render(<ProjectCard project={{ ...project('Alpha'), userId: 'someone_else' }} />, { wrapper: TestWrapper });

    expect(screen.getByTestId('project-card-name')).toHaveAttribute('tabindex', '0');
    expect(screen.queryByTestId('project-card-menu-btn')).toBeNull();
  });
});

describe('ProjectCard updated date', () => {
  // Half-opacity text.primary on the white card was about 2.3:1; text.tertiary clears 4.5:1 in both modes.
  it('sets the date in the tertiary text colour at full opacity', () => {
    render(<ProjectCard project={project('Alpha')} />, { wrapper: TestWrapper });

    const updated = getComputedStyle(screen.getByTestId('project-card-updated'));
    expect(updated.color).toBe('var(--joy-palette-text-tertiary)');
    expect(updated.opacity).not.toBe('0.5');
  });
});

describe('ProjectCard owner name', () => {
  // The provider stores the mode, so a previous render would otherwise win over defaultMode.
  beforeEach(() => localStorage.clear());

  it.each([
    ['light', 'rgb(11, 107, 203)'],
    ['dark', 'rgb(59, 130, 246)'],
  ] as const)('uses the %s mode brand colour', (mode, color) => {
    render(
      <CssVarsProvider theme={appTheme} defaultMode={mode}>
        <ProjectCard project={project('Alpha')} />
      </CssVarsProvider>
    );

    expect(getComputedStyle(screen.getByTestId('project-card-owner')).color).toBe(color);
  });
});
