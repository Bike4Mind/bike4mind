import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import type { SkyGreetingResponse } from '@client/pages/api/sky-greeting/index';
import NotebookSplash from './NotebookSplash';
import { TEMPORARY_CHAT_INTRO_TEXT } from './TemporaryChatIntro';
import { useTemporaryChat } from '@client/app/stores/useTemporaryChat';

const apiGet = vi.fn();
const isMobile = vi.fn(() => false);
const splashSettings = { showSplashCards: false };

vi.mock('@client/app/contexts/ApiContext', () => ({ api: { get: (url: string) => apiGet(url) } }));
vi.mock('@client/app/contexts/UserContext', () => ({ useUser: () => ({ currentUser: { name: 'Ada' } }) }));
vi.mock('@client/app/contexts/UserSettingsContext', () => ({
  useUserSettings: () => ({ settings: splashSettings }),
}));
vi.mock('@client/app/hooks/data/modals', () => ({ useGetModals: () => [] }));
vi.mock('@client/app/hooks/useIsMobile', () => ({ useIsMobile: () => isMobile() }));
vi.mock('@client/app/hooks/useGetLogo', () => ({ default: () => null }));
vi.mock('@client/app/hooks/useChatInput', () => ({
  useChatInput: (selector: (s: { setChatInputValue: () => void }) => unknown) =>
    selector({ setChatInputValue: () => undefined }),
}));
vi.mock('./NewUserWelcome', () => ({ default: () => <div data-testid="new-user-welcome" /> }));
vi.mock('next/image', () => ({ default: () => null }));

const appTheme = extendTheme({ ...getThemeConfig() });

const SKY: SkyGreetingResponse = {
  moon: {
    emoji: 'moon',
    phase: 'Waxing Gibbous',
    illumination: 82,
    daysToFullMoon: 2,
    nextFullMoonName: 'Cold Moon',
  },
  planet: 'Jupiter and Saturn evening show',
  onThisDay: null,
  timestamp: '2026-12-01T00:00:00.000Z',
};

function renderSplash() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <CssVarsProvider theme={appTheme}>
        <NotebookSplash />
      </CssVarsProvider>
    </QueryClientProvider>
  );
  return queryClient;
}

const skyBox = () => screen.getByTestId('notebook-splash-sky-greeting');

describe('NotebookSplash sky greeting', () => {
  beforeEach(() => {
    apiGet.mockReset();
    isMobile.mockReturnValue(false);
  });

  it('reserves the two-line box, empty and hidden, while the greeting is pending', async () => {
    apiGet.mockReturnValue(new Promise(() => undefined));
    renderSplash();

    await waitFor(() => expect(apiGet).toHaveBeenCalledWith('/api/sky-greeting'));
    const box = skyBox();
    expect(box.textContent).toBe('');
    expect(box.getAttribute('aria-hidden')).toBe('true');
    expect(getComputedStyle(box).minHeight).toMatch(/^calc\(2 \* 13px/);
    // The box sits above the welcome card, so reserving it is what keeps the card still.
    expect(box.compareDocumentPosition(screen.getByTestId('new-user-welcome'))).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it('fills the same box with the moon and planet lines once the greeting lands', async () => {
    let resolve: (value: { data: SkyGreetingResponse }) => void = () => undefined;
    apiGet.mockReturnValue(new Promise(r => (resolve = r)));
    renderSplash();

    await waitFor(() => expect(apiGet).toHaveBeenCalled());
    const pendingBox = skyBox();
    resolve({ data: SKY });

    await waitFor(() => expect(skyBox()).toHaveTextContent('Waxing Gibbous (82% illuminated)'));
    expect(skyBox()).toBe(pendingBox);
    expect(skyBox()).toHaveTextContent('Cold Moon in 2 days');
    expect(skyBox()).toHaveTextContent('Jupiter and Saturn evening show');
    expect(skyBox().hasAttribute('aria-hidden')).toBe(false);
    expect(getComputedStyle(skyBox()).minHeight).toMatch(/^calc\(2 \* 13px/);
    // The reserve above is computed from these: two 13px lines, 4px apart.
    const planetLine = screen.getByText('Jupiter and Saturn evening show');
    const moonLine = planetLine.previousElementSibling as HTMLElement;
    expect(getComputedStyle(moonLine).fontSize).toBe('13px');
    expect(getComputedStyle(planetLine).fontSize).toBe('13px');
    expect(getComputedStyle(planetLine).marginTop).toBe('4px');
  });

  it('keeps the reserved box, empty, when the greeting request fails', async () => {
    apiGet.mockRejectedValue(new Error('boom'));
    const queryClient = renderSplash();

    await waitFor(() => expect(queryClient.getQueryState(['sky-greeting'])?.status).toBe('error'));
    const box = skyBox();
    expect(box.textContent).toBe('');
    expect(box.getAttribute('aria-hidden')).toBe('true');
    expect(getComputedStyle(box).minHeight).toMatch(/^calc\(2 \* 13px/);
  });

  it('reserves a third line on mobile, where the full-moon suffix wraps', async () => {
    isMobile.mockReturnValue(true);
    apiGet.mockReturnValue(new Promise(() => undefined));
    renderSplash();

    await waitFor(() => expect(apiGet).toHaveBeenCalled());
    expect(getComputedStyle(skyBox()).minHeight).toMatch(/^calc\(3 \* 13px/);
  });
});

describe('NotebookSplash column', () => {
  beforeEach(() => {
    apiGet.mockReset();
    apiGet.mockReturnValue(new Promise(() => undefined));
    isMobile.mockReturnValue(false);
    splashSettings.showSplashCards = false;
  });

  const column = () => screen.getByTestId('notebook-splash-column');
  const CENTRED_OFFSET = 'max(calc(16px + 8vh), calc(50vh - 200px))';
  // jsdom drops a max() value from computed style, so read padding-top from the column's own generated rule.
  const columnPaddingTop = () => {
    const css = [...document.querySelectorAll('style')].map(tag => tag.textContent ?? '').join('');
    for (const cls of column().classList) {
      const rule = css.match(new RegExp(`\\.${cls}\\{[^}]*?padding-top:([^;}]+)`));
      if (rule) return rule[1];
    }
    return undefined;
  };

  // Centring the column moved what was on screen whenever the tour offer (about 119px) arrived in the welcome
  // card or the composer below changed the pane height. A top offset that follows only the viewport leaves
  // everything above a late arrival where it was.
  it('hangs from a viewport-based top offset instead of centring on its content', () => {
    renderSplash();

    expect(getComputedStyle(column()).justifyContent).toBe('flex-start');
    expect(columnPaddingTop()).toBe(CENTRED_OFFSET);
  });

  // The greeting alone sits mid-pane; with the cards below it the offset stays short so they fit above the composer.
  it('uses the short top offset while the prompt cards are on', () => {
    splashSettings.showSplashCards = true;
    renderSplash();

    expect(columnPaddingTop()).toBe('calc(16px + 8vh)');
  });

  it('still scrolls when the content outgrows a short pane', () => {
    renderSplash();

    expect(getComputedStyle(column()).overflow).toBe('auto');
  });

  it('keeps the same anchoring and scrolling on mobile', () => {
    isMobile.mockReturnValue(true);
    renderSplash();

    expect(getComputedStyle(column()).overflow).toBe('auto');
    expect(getComputedStyle(column()).justifyContent).toBe('flex-start');
    expect(columnPaddingTop()).toBe(CENTRED_OFFSET);
  });

  it('renders the welcome card below the greeting, so its late growth only pushes content further down', () => {
    renderSplash();

    const header = screen.getByTestId('notebook-splash-sky-greeting');
    const welcome = screen.getByTestId('new-user-welcome');
    expect(header.compareDocumentPosition(welcome) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe('NotebookSplash with Temporary chat on', () => {
  beforeEach(() => {
    apiGet.mockReset();
    apiGet.mockReturnValue(new Promise(() => undefined));
    isMobile.mockReturnValue(false);
    splashSettings.showSplashCards = true;
    useTemporaryChat.getState().reset();
  });

  it('shows the temporary chat intro in place of the logo, greeting, welcome card and prompt cards', () => {
    useTemporaryChat.getState().setEnabled(true);
    renderSplash();

    const intro = screen.getByTestId('notebook-splash-temporary-intro');
    expect(intro).toHaveTextContent('Temporary chat');
    expect(intro).toHaveTextContent(TEMPORARY_CHAT_INTRO_TEXT);
    expect(screen.queryByTestId('notebook-splash-sky-greeting')).not.toBeInTheDocument();
    expect(screen.queryByTestId('new-user-welcome')).not.toBeInTheDocument();
  });

  // The intro is alone on the screen, so it takes the centred offset even when the prompt cards are on.
  it('centres the intro whatever the prompt-card setting', () => {
    useTemporaryChat.getState().setEnabled(true);
    renderSplash();

    const column = screen.getByTestId('notebook-splash-column');
    const css = [...document.querySelectorAll('style')].map(tag => tag.textContent ?? '').join('');
    const paddingTop = [...column.classList]
      .map(cls => css.match(new RegExp(`\\.${cls}\\{[^}]*?padding-top:([^;}]+)`))?.[1])
      .find(Boolean);
    expect(paddingTop).toBe('max(calc(16px + 8vh), calc(50vh - 200px))');
  });

  it('brings the greeting back once the button is turned off', () => {
    useTemporaryChat.getState().setEnabled(true);
    renderSplash();
    act(() => useTemporaryChat.getState().setEnabled(false));

    expect(screen.queryByTestId('notebook-splash-temporary-intro')).not.toBeInTheDocument();
    expect(screen.getByTestId('notebook-splash-sky-greeting')).toBeInTheDocument();
  });
  // A switch fades the new content in; the splash's first appearance does not animate.
  it('fades the content in only after a switch, both ways', () => {
    renderSplash();
    expect(screen.getByTestId('notebook-splash-content')).not.toHaveAttribute('data-animated');

    act(() => useTemporaryChat.getState().setEnabled(true));
    expect(screen.getByTestId('notebook-splash-content')).toHaveAttribute('data-animated', 'true');

    act(() => useTemporaryChat.getState().setEnabled(false));
    expect(screen.getByTestId('notebook-splash-content')).toHaveAttribute('data-animated', 'true');
  });
});
