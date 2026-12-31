// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { render, screen, act, waitFor } from '@testing-library/react';
import { toast } from 'sonner';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import { useClientOutdatedStore } from '@client/app/stores/useClientOutdatedStore';
import { ClientProviders } from './providers';

/**
 * Pins that the reload banner is mounted in the app tree. Everything around it is stubbed; this is
 * not a test of those providers.
 */

const { passthrough, none } = vi.hoisted(() => ({
  passthrough: ({ children }: { children?: React.ReactNode }) => children ?? null,
  none: () => null,
}));

vi.mock('@tanstack/react-query-persist-client', () => ({ PersistQueryClientProvider: passthrough }));
vi.mock('idb-keyval', () => ({ get: vi.fn(), set: vi.fn(), del: vi.fn() }));
vi.mock('nuqs/adapters/next/pages', () => ({ NuqsAdapter: passthrough }));
vi.mock('@client/app/contexts/ApiContext', () => ({ ApiProvider: passthrough }));
vi.mock('@client/app/utils/themes', async importOriginal => {
  const actual = await importOriginal<typeof import('@client/app/utils/themes')>();
  return { ...actual, AppTheme: passthrough };
});
vi.mock('@client/app/contexts/WebsocketConfigProvider', () => ({ WebsocketConfigProvider: passthrough }));
vi.mock('@client/app/contexts/UserContext', () => ({ UserProvider: passthrough }));
vi.mock('@client/app/contexts/ServerStatusProvider', () => ({ ServerStatusProvider: passthrough }));
vi.mock('@client/app/contexts/TranslationProvider', () => ({ TranslationProvider: passthrough }));
vi.mock('@client/app/components/DefaultMetaTags', () => ({ default: none }));
vi.mock('@client/app/components/ConfirmationModal', () => ({ default: none }));
vi.mock('@client/app/components/auth/StepUpModal', () => ({ default: none }));
vi.mock('@client/app/components/WebsocketReactQueryInvalidateListener', () => ({ default: none }));
vi.mock('@client/app/components/GenerationUpdatesListener', () => ({ default: none }));
vi.mock('@client/app/components/CreditBalanceSyncListener', () => ({ default: none }));
vi.mock('@client/app/components/Credits/SelectedAccountSync', () => ({
  SelectedAccountSync: () => <div data-testid="selected-account-sync" />,
}));
vi.mock('@client/app/hooks/data/OrgModelCatalogSync', () => ({ OrgModelCatalogSync: none }));
vi.mock('@client/app/components/AgentExecutionSubscriber', () => ({ default: none }));
vi.mock('@client/app/components/stripe/StripeCheckoutSuccessHandler', () => ({ default: none }));
vi.mock('@client/app/components/stripe/StripePaymentReturnHandler', () => ({ default: none }));
vi.mock('@client/app/components/CookieConsentBanner', () => ({ CookieConsentBanner: none }));
vi.mock('@client/app/components/ImpersonationBanner', () => ({
  ImpersonationBanner: () => <div data-testid="impersonation-banner" />,
}));
vi.mock('@client/app/components/status/IncidentBanner', () => ({ IncidentBanner: none }));
vi.mock('@client/app/components/QuestPreparationOverlay', () => ({ QuestPreparationOverlay: none }));
vi.mock('@client/app/utils/localStorageCleanup', () => ({ runLocalStorageCleanup: vi.fn() }));
vi.mock('@client/app/utils/sessionBootstrap', () => ({
  revalidateSessionOnFocus: vi.fn(),
  scheduleSessionRevalidation: () => () => {},
}));
vi.mock('@client/app/utils/refreshCoordinator', () => ({ listenForSiblingRefresh: () => () => {} }));

const appTheme = extendTheme({ ...getThemeConfig() });

const mount = () =>
  render(
    <CssVarsProvider theme={appTheme}>
      <ClientProviders>
        <div />
      </ClientProviders>
    </CssVarsProvider>
  );

it('ClientProviders keeps the selected account in sync outside the sidebar', () => {
  mount();
  expect(screen.getByTestId('selected-account-sync')).toBeTruthy();
});

describe('ClientProviders mounts the outdated-client banner', () => {
  beforeEach(() => useClientOutdatedStore.setState({ outdated: false }));

  it('shows nothing until a deploy is detected', () => {
    mount();
    expect(screen.queryByTestId('client-outdated-banner')).toBeNull();
    expect(screen.getByTestId('impersonation-banner')).toBeTruthy();
  });

  it('shows the banner once the client is marked outdated', () => {
    mount();
    act(() => useClientOutdatedStore.getState().markOutdated());
    expect(screen.getByTestId('client-outdated-banner')).toBeTruthy();
  });
});

// The phone notebook header (layouts/Notebook/Header.tsx) is fixed at the top, --notebook-header-height tall, with
// its menu, search and new chat buttons at y 12-44. jsdom runs no CSS, so the top toast list's phone offset is read
// from the vars sonner puts on the list (its max-width 600px query uses them) and resolved against globals.css.
const HEADER_BUTTONS_BOTTOM_PX = 44;
const PX_PER_REM = 16;
const headerHeightPx =
  PX_PER_REM *
  Number(
    /--notebook-header-height:\s*([\d.]+)rem/.exec(readFileSync(path.resolve(__dirname, 'globals.css'), 'utf8'))?.[1]
  );

// Resolves `Npx` or `calc(var(--notebook-header-height) + Npx)`; anything else fails the test rather than guess.
const toPx = (value: string) => {
  const expr = value.trim().replace('var(--notebook-header-height)', `${headerHeightPx}px`);
  const terms = /^calc\((.+)\)$/.exec(expr)?.[1].split(' + ') ?? [expr];
  return terms.reduce((sum, term) => {
    const px = /^(\d+(?:\.\d+)?)px$/.exec(term.trim());
    if (!px) throw new Error(`unresolved offset term: ${term}`);
    return sum + Number(px[1]);
  }, 0);
};

const toastList = (y: 'top' | 'bottom', x: 'center' | 'right') =>
  document.querySelector<HTMLElement>(`[data-sonner-toaster][data-y-position="${y}"][data-x-position="${x}"]`);

describe('ClientProviders toaster placement on a phone', () => {
  afterEach(() => toast.dismiss());

  it('starts a top-center toast below the phone header, clear of its buttons', async () => {
    expect(headerHeightPx).toBe(56);
    mount();
    act(() => {
      toast.success('Adding file', { position: 'top-center' });
    });
    await waitFor(() => expect(toastList('top', 'center')).not.toBeNull());

    const top = toPx(toastList('top', 'center')!.style.getPropertyValue('--mobile-offset-top'));
    expect(top).toBeGreaterThanOrEqual(headerHeightPx);
    expect(top).toBeGreaterThanOrEqual(HEADER_BUTTONS_BOTTOM_PX);
  });

  it('keeps the default bottom-right toast and the desktop offsets where sonner puts them', async () => {
    mount();
    act(() => {
      toast.success('Saved');
    });
    await waitFor(() => expect(toastList('bottom', 'right')).not.toBeNull());

    const list = toastList('bottom', 'right')!;
    for (const side of ['bottom', 'left', 'right'])
      expect(list.style.getPropertyValue(`--mobile-offset-${side}`)).toBe('16px');
    for (const side of ['top', 'bottom', 'left', 'right'])
      expect(list.style.getPropertyValue(`--offset-${side}`)).toBe('24px');
  });
});
