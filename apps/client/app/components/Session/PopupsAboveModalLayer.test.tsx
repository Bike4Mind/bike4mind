import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Dropdown, Menu, MenuButton, MenuItem } from '@mui/joy';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import PopupsAboveModalLayer, { raisePopupsAboveModal } from './PopupsAboveModalLayer';

const appTheme = extendTheme({ ...getThemeConfig() });

const OpenMenu = ({ testId }: { testId: string }) => (
  <Dropdown open>
    <MenuButton>Open</MenuButton>
    <Menu data-testid={testId}>
      <MenuItem>Item</MenuItem>
    </Menu>
  </Dropdown>
);

describe('raisePopupsAboveModal', () => {
  it('puts popups above the modal layer and below snackbars and tooltips', () => {
    const raised = raisePopupsAboveModal(appTheme);

    expect(raised.zIndex.popup).toBe(appTheme.zIndex.modal + 1);
    expect(raised.zIndex.popup).toBeLessThan(appTheme.zIndex.snackbar);
    expect(raised.zIndex.popup).toBeLessThan(appTheme.zIndex.tooltip);
    expect(String(raised.vars.zIndex.popup)).toBe(`calc(${appTheme.vars.zIndex.modal} + 1)`);
    expect(raised.zIndex.modal).toBe(appTheme.zIndex.modal);
  });
});

describe('PopupsAboveModalLayer', () => {
  it('lifts portaled menus opened inside it, and leaves menus outside it alone', () => {
    render(
      <CssVarsProvider theme={appTheme}>
        <OpenMenu testId="outside-menu" />
        <PopupsAboveModalLayer>
          <OpenMenu testId="inside-menu" />
        </PopupsAboveModalLayer>
      </CssVarsProvider>
    );

    const inside = screen.getByTestId('inside-menu');
    const outside = screen.getByTestId('outside-menu');

    // Both portal out to <body>, so only the scoped theme can tell them apart.
    expect(inside.parentElement).toBe(document.body);
    // jsdom does not resolve var()/calc(), so assert on the variable each one reads.
    expect(getComputedStyle(inside).zIndex).toMatch(/calc\(var\(--joy-zIndex-modal[^)]*\) \+ 1\)/);
    expect(getComputedStyle(inside).zIndex).not.toContain('--joy-zIndex-popup');
    expect(getComputedStyle(outside).zIndex).toContain('--joy-zIndex-popup');
    expect(getComputedStyle(outside).zIndex).not.toContain('--joy-zIndex-modal');
  });
});
