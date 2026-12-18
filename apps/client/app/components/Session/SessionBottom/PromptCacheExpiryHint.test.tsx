import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import PromptCacheExpiryHint from './PromptCacheExpiryHint';

const appTheme = extendTheme({ ...getThemeConfig() });
const TestWrapper = ({ children }: { children: React.ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

describe('PromptCacheExpiryHint', () => {
  it('tints the chip and keeps the text closed until hovered', async () => {
    render(
      <PromptCacheExpiryHint credits={2400}>
        <button>Cache lifetime</button>
      </PromptCacheExpiryHint>,
      { wrapper: TestWrapper }
    );
    expect(screen.getByTestId('prompt-cache-expiry-anchor').hasAttribute('data-expired')).toBe(true);
    expect(screen.queryByTestId('prompt-cache-expiry-hint')).toBeNull();

    await userEvent.hover(screen.getByRole('button', { name: 'Cache lifetime' }));
    const lines = (await screen.findByTestId('prompt-cache-expiry-hint')).children;
    expect(lines[0].textContent).toBe('Cache expired');
    expect(lines[1].textContent).toBe('Next message about 2,400 credits');
  });

  it.each([false, true])('escapes the composer while preserving local window layers (%s)', async localWindow => {
    render(
      <div
        data-testid="window"
        data-chat-overlay-root={localWindow ? '' : undefined}
        style={{ position: 'fixed', zIndex: 1300 }}
      >
        <div data-testid="composer" style={{ position: 'relative', zIndex: 10, overflow: 'hidden' }}>
          <PromptCacheExpiryHint credits={2400}>
            <button>Cache lifetime</button>
          </PromptCacheExpiryHint>
        </div>
      </div>,
      { wrapper: TestWrapper }
    );
    await userEvent.hover(screen.getByRole('button', { name: 'Cache lifetime' }));
    const hint = await screen.findByTestId('prompt-cache-expiry-hint');
    expect(screen.getByTestId('composer').contains(hint)).toBe(false);
    expect(screen.getByTestId('window').contains(hint)).toBe(localWindow);
    expect(getComputedStyle(screen.getByRole('tooltip')).zIndex).toBe('1200');
  });

  it('shows neither tint nor text without a figure', async () => {
    render(
      <PromptCacheExpiryHint credits={null}>
        <button>Cache lifetime</button>
      </PromptCacheExpiryHint>,
      { wrapper: TestWrapper }
    );
    expect(screen.getByTestId('prompt-cache-expiry-anchor').hasAttribute('data-expired')).toBe(false);
    await userEvent.hover(screen.getByRole('button', { name: 'Cache lifetime' }));
    expect(screen.queryByTestId('prompt-cache-expiry-hint')).toBeNull();
  });
});
