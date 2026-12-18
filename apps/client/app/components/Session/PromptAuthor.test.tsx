// @vitest-environment jsdom
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { render, screen } from '@testing-library/react';
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { getThemeConfig } from '@client/app/utils/themes';
import PromptAuthor from './PromptAuthor';

const users = vi.hoisted(() => ({ byId: {} as Record<string, { name?: string; username?: string } | undefined> }));
vi.mock('@client/app/hooks/data/user', () => ({
  useGetUser: (id: string) => ({ data: users.byId[id] }),
}));
vi.mock('@client/app/contexts/UserContext', () => ({
  useUser: (pick: (s: { currentUser: { id: string } }) => unknown) => pick({ currentUser: { id: 'user-1' } }),
}));

const appTheme = extendTheme({ ...getThemeConfig() });
const renderAuthor = (userId: string | undefined) =>
  render(
    <CssVarsProvider theme={appTheme}>
      <PromptAuthor senderId={userId}>
        <div data-testid="prompt-body">What if oven 2 is down?</div>
      </PromptAuthor>
    </CssVarsProvider>
  );

describe('PromptAuthor', () => {
  it('signs the message with the sender name and keeps the message', () => {
    users.byId = { 'user-2': { name: 'Anna Reyes', username: 'anna' } };
    renderAuthor('user-2');

    expect(screen.getByTestId('prompt-author-name').textContent).toBe('Anna Reyes');
    expect(screen.getByTestId('prompt-author').getAttribute('data-author-id')).toBe('user-2');
    expect(screen.getByTestId('prompt-body')).toBeTruthy();
  });

  it('falls back to the username, and shows no name line until the sender is known', () => {
    users.byId = { 'user-2': { username: 'anna' } };
    const { unmount } = renderAuthor('user-2');
    expect(screen.getByTestId('prompt-author-name').textContent).toBe('anna');
    unmount();

    users.byId = {};
    renderAuthor('user-3');
    expect(screen.queryByTestId('prompt-author-name')).toBeNull();
    expect(screen.getByTestId('prompt-body')).toBeTruthy();
  });

  it("leaves the viewer's own message, and one with no recorded sender, unsigned", () => {
    const { unmount } = renderAuthor('user-1');
    expect(screen.queryByTestId('prompt-author')).toBeNull();
    expect(screen.getByTestId('prompt-body')).toBeTruthy();
    unmount();

    renderAuthor(undefined);
    expect(screen.queryByTestId('prompt-author')).toBeNull();
    expect(screen.getByTestId('prompt-body')).toBeTruthy();
  });
});
