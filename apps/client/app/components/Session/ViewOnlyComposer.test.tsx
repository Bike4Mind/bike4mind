import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import { ViewOnlyComposer } from './ViewOnlyComposer';

const owner = vi.hoisted(() => ({ name: 'Ada Owner' as string | undefined }));
vi.mock('@client/app/hooks/useCollaborator', () => ({
  useCollaborator: () => ({ name: owner.name }),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_key: string, fallback: string, values?: Record<string, string>) =>
      fallback.replace(/\{\{(\w+)\}\}/g, (_, name: string) => values?.[name] ?? ''),
  }),
}));

const appTheme = extendTheme({ ...getThemeConfig() });
const renderComposer = () =>
  render(
    <CssVarsProvider theme={appTheme}>
      <ViewOnlyComposer ownerId="owner" />
    </CssVarsProvider>
  );

describe('ViewOnlyComposer', () => {
  it('names the owner to ask for edit access, with no input to type into', () => {
    owner.name = 'Ada Owner';
    renderComposer();

    expect(screen.getByTestId('session-view-only-composer')).toHaveTextContent(
      'You can view this notebook. Ask Ada Owner for edit access to send messages.'
    );
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  });

  it('falls back to "its owner" before the owner has loaded', () => {
    owner.name = undefined;
    renderComposer();

    expect(screen.getByTestId('session-view-only-composer')).toHaveTextContent('Ask its owner for edit access');
  });

  it('places a passed action beside the notice', () => {
    render(
      <CssVarsProvider theme={appTheme}>
        <ViewOnlyComposer ownerId="owner" action={<button data-testid="action-btn" />} />
      </CssVarsProvider>
    );

    expect(screen.getByTestId('session-view-only-composer')).toContainElement(screen.getByTestId('action-btn'));
    expect(screen.getByRole('status')).not.toContainElement(screen.getByTestId('action-btn'));
  });
});
