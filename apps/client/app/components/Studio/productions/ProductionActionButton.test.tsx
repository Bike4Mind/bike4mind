import type { ReactNode } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { describe, expect, it, vi } from 'vitest';
import type { ProductionAction } from '@bike4mind/common';
import { getThemeConfig } from '@client/app/utils/themes';
import ProductionActionButton from './ProductionActionButton';
import { ProductionActionsContext, type ProductionActions } from './productionActionsContext';

const appTheme = extendTheme({ ...getThemeConfig() });
const ACTION: ProductionAction = { kind: 'regenerate_shot', shotId: 'shot-1' };
const TEST_ID = 'production-shot-0-regenerate-btn';

const makeActions = (overrides: Partial<ProductionActions> = {}): ProductionActions => ({
  running: null,
  run: vi.fn(async () => undefined),
  creditsFor: () => 12,
  ...overrides,
});

const renderButton = (actions: ProductionActions | null, unavailableReason?: string) => {
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <CssVarsProvider theme={appTheme}>
      <ProductionActionsContext.Provider value={actions}>{children}</ProductionActionsContext.Provider>
    </CssVarsProvider>
  );
  return render(
    <ProductionActionButton
      action={ACTION}
      label="Regenerate"
      testId={TEST_ID}
      unavailableReason={unavailableReason}
    />,
    { wrapper: Wrapper }
  );
};

describe('ProductionActionButton', () => {
  it('shows the estimated cost and runs the action', () => {
    const actions = makeActions();
    renderButton(actions);
    const button = screen.getByTestId(TEST_ID);
    expect(button.textContent).toContain('~12');
    expect(button).not.toHaveAttribute('aria-describedby');
    fireEvent.click(button);
    expect(actions.run).toHaveBeenCalledWith(ACTION);
  });

  it('stays visible but disabled with its reason while the item cannot take the action', async () => {
    renderButton(makeActions(), 'Give this shot a prompt first');
    const button = screen.getByTestId(TEST_ID) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button).toHaveAccessibleDescription('Give this shot a prompt first');
    fireEvent.mouseOver(button.parentElement!);
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Give this shot a prompt first');
  });

  it('names a lock before the item reason', async () => {
    renderButton(makeActions({ blockedReason: 'Saving your latest edits first' }), 'Give this shot a prompt first');
    const button = screen.getByTestId(TEST_ID);
    expect(button).toHaveAccessibleDescription('Saving your latest edits first');
    fireEvent.mouseOver(button.parentElement!);
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Saving your latest edits first');
    expect(screen.queryByText('Give this shot a prompt first')).toBeNull();
  });

  it('renders nothing outside the actions context', () => {
    renderButton(null);
    expect(screen.queryByTestId(TEST_ID)).toBeNull();
  });

  it('stays visible but disabled while a lock blocks it', () => {
    renderButton(makeActions({ blockedReason: 'Direct is editing this production' }));
    expect((screen.getByTestId(TEST_ID) as HTMLButtonElement).disabled).toBe(true);
  });

  it('stays visible but disabled while another action runs', () => {
    renderButton(makeActions({ running: { kind: 'change_music' } }));
    expect((screen.getByTestId(TEST_ID) as HTMLButtonElement).disabled).toBe(true);
  });
});
