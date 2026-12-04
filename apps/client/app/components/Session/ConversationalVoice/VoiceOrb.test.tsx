import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import { VoiceOrb } from './VoiceOrb';

const appTheme = extendTheme({ ...getThemeConfig() });
const renderOrb = (ui: React.ReactElement) => render(<CssVarsProvider theme={appTheme}>{ui}</CssVarsProvider>);

describe('VoiceOrb', () => {
  it('exposes its state on the root', () => {
    renderOrb(<VoiceOrb state="speaking" />);
    expect(screen.getByTestId('voice-orb').getAttribute('data-state')).toBe('speaking');
  });

  it('is as wide as the size prop', () => {
    renderOrb(<VoiceOrb state="listening" size={24} />);
    expect(getComputedStyle(screen.getByTestId('voice-orb')).width).toBe('24px');
  });

  it('defaults to 24px', () => {
    renderOrb(<VoiceOrb state="muted" />);
    expect(getComputedStyle(screen.getByTestId('voice-orb')).width).toBe('24px');
  });

  it('hides the spinning ring from assistive tech', () => {
    renderOrb(<VoiceOrb state="connecting" />);
    const ring = screen.getByTestId('voice-orb').lastElementChild;
    expect(ring).toHaveAttribute('aria-hidden', 'true');
  });
});
