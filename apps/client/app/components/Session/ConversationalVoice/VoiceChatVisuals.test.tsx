import React from 'react';
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import { CallerSpeakingBubble, isSpokenTurn, SpokenTag, VoiceThinkingLine } from './VoiceChatVisuals';

const appTheme = extendTheme({ ...getThemeConfig() });
const wrap = (ui: React.ReactElement) => render(<CssVarsProvider theme={appTheme}>{ui}</CssVarsProvider>);

describe('voice chat visuals', () => {
  it('treats only a voice-marked turn as spoken', () => {
    expect(isSpokenTurn({ session: { id: 's', userId: 'u', inputMode: 'voice' } })).toBe(true);
    expect(isSpokenTurn({ session: { id: 's', userId: 'u' } })).toBe(false);
    expect(isSpokenTurn(undefined)).toBe(false);
  });

  it('renders the Spoken tag, the thinking line and the speaking bubble', () => {
    wrap(
      <>
        <SpokenTag />
        <VoiceThinkingLine status="Searching the web" />
        <CallerSpeakingBubble />
      </>
    );
    expect(screen.getByTestId('voice-spoken-tag').textContent).toContain('Spoken');
    expect(screen.getByTestId('voice-thinking-line').textContent).toBe('Searching the web');
    expect(screen.getByRole('status', { name: 'You are speaking' })).toBeTruthy();
  });
});
