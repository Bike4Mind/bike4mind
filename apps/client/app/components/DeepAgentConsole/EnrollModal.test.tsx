import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import EnrollModal from './EnrollModal';

const useDeepAgentRoles = vi.fn();
vi.mock('@client/app/hooks/data/deepAgents', () => ({ useDeepAgentRoles: (open: boolean) => useDeepAgentRoles(open) }));

const appTheme = extendTheme({ ...getThemeConfig() });
const TestWrapper = ({ children }: { children: ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

const SERVED = [
  { role: 'default', description: 'General' },
  { role: 'paper-repro', description: 'Repro' },
  { role: 'acme-role', description: '' },
];

const onSubmit = vi.fn();
const renderModal = (open = true) =>
  render(
    <TestWrapper>
      <EnrollModal open={open} onClose={() => {}} onEnroll={onSubmit} pending={false} />
    </TestWrapper>
  );

const openRoleSelect = () => fireEvent.click(within(screen.getByTestId('enroll-role-select')).getByRole('combobox'));
const listedRoles = () => screen.getAllByTestId(/^role-option-/).map(el => el.getAttribute('data-testid'));

beforeEach(() => {
  vi.clearAllMocks();
});

describe('EnrollModal role options', () => {
  it('lists the served roles in order', () => {
    useDeepAgentRoles.mockReturnValue({ data: SERVED });
    renderModal();
    openRoleSelect();

    expect(listedRoles()).toEqual(['role-option-default', 'role-option-paper-repro', 'role-option-acme-role']);
    expect(screen.getByTestId('role-option-acme-role').textContent).toBe('acme-role');
  });

  it.each([
    ['the request failed', { data: undefined, isError: true }],
    ['the list is empty', { data: [] }],
  ])('falls back to the built-in roles when %s', (_label, result) => {
    useDeepAgentRoles.mockReturnValue(result);
    renderModal();
    openRoleSelect();

    expect(listedRoles()).toEqual(['role-option-default', 'role-option-paper-repro']);
  });

  it('submits a served contributed role', () => {
    useDeepAgentRoles.mockReturnValue({ data: SERVED });
    renderModal();
    fireEvent.change(screen.getByTestId('enroll-name-input').querySelector('input')!, { target: { value: 'Scout' } });
    fireEvent.change(screen.getByTestId('enroll-goal-input').querySelector('textarea')!, {
      target: { value: 'Find things' },
    });
    openRoleSelect();
    fireEvent.click(screen.getByTestId('role-option-acme-role'));
    fireEvent.click(screen.getByTestId('enroll-submit-btn'));

    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ role: 'acme-role' }));
  });

  it('does not fetch roles while closed', () => {
    useDeepAgentRoles.mockReturnValue({ data: undefined });
    renderModal(false);

    expect(useDeepAgentRoles).toHaveBeenCalledWith(false);
    expect(useDeepAgentRoles).not.toHaveBeenCalledWith(true);
  });
});
