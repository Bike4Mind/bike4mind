import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';

import CollapseButton from './CollapseButton';

const appTheme = extendTheme({ ...getThemeConfig() });
const TestWrapper = ({ children }: { children: React.ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

describe('CollapseButton', () => {
  it('is named "Expand sidebar" when the sidebar is collapsed', () => {
    const onClick = vi.fn();
    render(<CollapseButton isOpenedSideNav={false} onClick={onClick} />, { wrapper: TestWrapper });
    fireEvent.click(screen.getByRole('button', { name: 'Expand sidebar' }));
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('is named "Collapse sidebar" when the sidebar is open', () => {
    render(<CollapseButton isOpenedSideNav onClick={vi.fn()} />, { wrapper: TestWrapper });
    expect(screen.getByRole('button', { name: 'Collapse sidebar' })).toBeInTheDocument();
  });
});
