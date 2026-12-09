import React from 'react';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { TEMPORARY_SESSION_RETENTION_DAYS } from '@bike4mind/common';
import { getThemeConfig } from '@client/app/utils/themes';
import TemporaryChatBanner from './TemporaryChatBanner';

const appTheme = extendTheme({ ...getThemeConfig() });

describe('TemporaryChatBanner', () => {
  it('says what is kept, what is not and when the chat is deleted', () => {
    render(
      <CssVarsProvider theme={appTheme}>
        <TemporaryChatBanner />
      </CssVarsProvider>
    );
    const marker = screen.getByTestId('temporary-chat-marker');
    expect(marker).toHaveTextContent('uses credits as usual');
    expect(marker).toHaveTextContent('Not in your notebook list or search');
    expect(marker).toHaveTextContent(`Deleted ${TEMPORARY_SESSION_RETENTION_DAYS} days after it was started`);
  });
});
