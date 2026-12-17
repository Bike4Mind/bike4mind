import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, fireEvent } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import { UiNavigationEvents } from '@bike4mind/common';
import { useCookieSettings } from '@client/app/components/CookieConsentBanner';
import { defaultFeedbackRollupWindow } from '@client/app/utils/feedbackRollupWindow';
import enLocale from '@client/app/locales/en.json';
import ProfileMenu, { AccountCard, closeSideNavOnOverlay } from './ProfileMenu';
import { useTutorialPicker } from '@client/app/components/tutorial/core/tutorialPickerStore';

// Just enough of the menu's data hooks to render it; none of these rows are under test here.
const router = vi.hoisted(() => ({ pathname: '/new', navigate: vi.fn() }));
vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => router.navigate,
  useLocation: ({ select }: { select: (location: { pathname: string }) => unknown }) =>
    select({ pathname: router.pathname }),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string, options?: Record<string, unknown>) =>
      (fallback ?? key).replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(options?.[name] ?? '')),
  }),
}));
vi.mock('@client/app/components/inbox/Badge', () => ({
  default: ({ children }: { children: React.ReactNode }) => children,
}));
const billing = vi.hoisted(() => ({ openView: vi.fn(), creditsEnabled: false }));
const analytics = vi.hoisted(() => ({ mutate: vi.fn() }));
const user = vi.hoisted(() => ({
  current: { id: 'u1', name: 'Jane' } as {
    id: string;
    name: string;
    photoUrl?: string | null;
    isAdmin?: boolean;
    adminPermissions?: string[];
  },
  avatarVersion: 0,
}));
const config = vi.hoisted(() => ({ cdnUrl: 'https://cdn.example.test' as string | undefined }));
vi.mock('@client/app/components/subscription/BillingDeepLinkModals', () => ({
  useBillingView: () => ({ view: undefined, openView: billing.openView, closeView: vi.fn() }),
}));
vi.mock('@client/app/contexts/InboxContext', () => ({
  useInbox: { getState: () => ({ setOpen: vi.fn() }) },
}));
vi.mock('@client/app/contexts/UserContext', () => ({
  useUser: (select: (s: unknown) => unknown) =>
    select({ currentUser: user.current, isAdmin: false, avatarVersion: user.avatarVersion }),
}));
const userSettings = vi.hoisted(() => ({ updatePreferences: vi.fn(), showHelp: false, tutorials: false }));
vi.mock('@client/app/contexts/UserSettingsContext', () => ({
  useUserSettings: () => ({
    updatePreferences: userSettings.updatePreferences,
    settings: { showHelp: userSettings.showHelp, textSize: 100 },
  }),
  useServerSettings: () => ({
    serverSettings: [{ settingName: 'EnableCoreTutorials', settingValue: userSettings.tutorials }],
  }),
}));
vi.mock('@client/app/hooks/data/analytics', () => ({ useLogEvent: () => ({ mutate: analytics.mutate }) }));
vi.mock('@client/app/hooks/data/settings', () => ({
  useGetSettingsValue: () => billing.creditsEnabled,
  useConfig: () => ({ data: config.cdnUrl === undefined ? undefined : { cdnUrl: config.cdnUrl } }),
}));
vi.mock('@client/app/hooks/data/user', () => ({
  useGetFriendRequests: () => ({ data: [] }),
  useReturnToAdmin: () => vi.fn(),
  useUserLogout: () => ({ mutate: vi.fn(), isPending: false }),
}));
vi.mock('@client/app/hooks/useAccessToken', () => ({
  useAccessToken: (select: (s: unknown) => unknown) => select({ impersonating: false }),
}));
vi.mock('@client/app/hooks/useAppVersion', () => ({ useAppVersion: () => ({ data: undefined }) }));
const desktopPromo = vi.hoisted(() => ({ enabled: false }));
vi.mock('@client/app/hooks/useDesktopPromoEnabled', () => ({ useDesktopPromoEnabled: () => desktopPromo.enabled }));
const preferenceArena = vi.hoisted(() => ({ enabled: false }));
vi.mock('@client/app/hooks/usePreferenceArenaEnabled', () => ({
  usePreferenceArenaEnabled: () => preferenceArena.enabled,
}));
const features = vi.hoisted(() => ({ enabled: new Set<string>() }));
vi.mock('@client/app/hooks/useFeatureEnabled', () => ({
  useFeatureEnabled: () => ({ isFeatureEnabled: (key: string) => features.enabled.has(key) }),
}));
const viewport = vi.hoisted(() => ({ phone: false }));
vi.mock('@client/app/hooks/useIsMobile', () => ({
  useIsMobile: () => viewport.phone,
  useIsTablet: () => viewport.phone,
}));
vi.mock('@client/app/hooks/data/entitlements', () => ({ useEntitlements: () => ({ data: undefined }) }));
type MockAccount = { id: string; name: string; personal: boolean; credits: number };
const accountsState = vi.hoisted(() => ({
  accounts: [] as MockAccount[],
  selectedAccount: null as MockAccount | null,
  refetchOrganizations: vi.fn(),
}));
vi.mock('@client/app/components/Credits/AccountSelector', () => ({
  useAccounts: () => ({
    accounts: accountsState.accounts,
    selectedAccount: accountsState.selectedAccount,
    setSelectedAccount: vi.fn(),
    showAccountType: accountsState.accounts.length > 1,
    refetchOrganizations: accountsState.refetchOrganizations,
  }),
}));
vi.mock('..', () => ({
  useNotebookLayout: (select: (s: unknown) => unknown) => select({ setOpenSideNav: vi.fn() }),
}));
const statusLink = vi.hoisted(() => ({ href: null as string | null }));
vi.mock('@client/app/components/status/statusData', () => ({ useStatusPageHref: () => statusLink.href }));

const appTheme = extendTheme({ ...getThemeConfig() });
const TestWrapper = ({ children }: { children: React.ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

describe('ProfileMenu AccountCard - enforceCredits gating', () => {
  it('shows the credit balance chip when showCredits is true', () => {
    render(
      <TestWrapper>
        <AccountCard name="Jane" typeLabel={null} credits={1234} selected onSelect={vi.fn()} showCredits />
      </TestWrapper>
    );

    expect(screen.getByText('1,234')).toBeInTheDocument();
  });

  it('hides the credit balance chip when showCredits is false (enforceCredits off)', () => {
    render(
      <TestWrapper>
        <AccountCard name="Jane" typeLabel={null} credits={1234} selected onSelect={vi.fn()} showCredits={false} />
      </TestWrapper>
    );

    expect(screen.queryByText('1,234')).not.toBeInTheDocument();
    // The rest of the card still renders - only the balance disappears.
    expect(screen.getByText('Jane')).toBeInTheDocument();
  });
});

describe('ProfileMenu AccountCard - semantics', () => {
  const renderCard = (props: Partial<React.ComponentProps<typeof AccountCard>> = {}) =>
    render(
      <TestWrapper>
        <AccountCard name="Jane" typeLabel="(Team)" credits={1234} selected onSelect={vi.fn()} showCredits {...props} />
      </TestWrapper>
    );

  it('is a menuitemradio that reflects its selected state', () => {
    const view = renderCard({ selected: true });
    expect(screen.getByTestId('profile-account-option').getAttribute('role')).toBe('menuitemradio');
    expect(screen.getByRole('menuitemradio').getAttribute('aria-checked')).toBe('true');
    view.unmount();
    renderCard({ selected: false });
    expect(screen.getByRole('menuitemradio').getAttribute('aria-checked')).toBe('false');
  });

  it('is named by its content, so the account type is announced with the name', () => {
    renderCard();
    expect(screen.getByRole('menuitemradio', { name: /Jane.*\(Team\)/ })).toBeInTheDocument();
  });

  it('hides the radio decoration from the accessibility tree', () => {
    renderCard({ bare: false });
    expect(screen.getAllByRole('menuitemradio')).toHaveLength(1);
  });
});

describe('ProfileMenu - avatar', () => {
  afterEach(() => {
    user.current = { id: 'u1', name: 'Jane' };
    user.avatarVersion = 0;
    config.cdnUrl = 'https://cdn.example.test';
    delete process.env.NEXT_PUBLIC_CDN_URL;
  });

  // The stored photoUrl is a bare storage key; used as a src it resolved against the route
  // (`/notebooks/profile-photos/...`) and 404'd on any page below the root.
  it('loads the photo from the CDN rather than relative to the current route', () => {
    user.current = { id: 'u1', name: 'Jane', photoUrl: 'profile-photos/u1/abc.png' };
    render(
      <TestWrapper>
        <ProfileMenu />
      </TestWrapper>
    );

    const img = screen.getByTestId('profile-menu-avatar').querySelector('img');
    expect(img?.getAttribute('src')).toBe('https://cdn.example.test/profile-photos/u1/abc.png');
  });

  it('shows the initial when there is no photo', () => {
    render(
      <TestWrapper>
        <ProfileMenu />
      </TestWrapper>
    );

    const avatar = screen.getByTestId('profile-menu-avatar');
    expect(avatar.querySelector('img')).toBeNull();
    expect(avatar.textContent).toBe('J');
  });

  it('treats a null photo like no photo', () => {
    user.current = { id: 'u1', name: 'Jane', photoUrl: null };
    render(
      <TestWrapper>
        <ProfileMenu />
      </TestWrapper>
    );

    const avatar = screen.getByTestId('profile-menu-avatar');
    expect(avatar.querySelector('img')).toBeNull();
    expect(avatar.textContent).toBe('J');
  });

  it('uses the build-time CDN while the runtime config is still loading', () => {
    process.env.NEXT_PUBLIC_CDN_URL = 'https://build-cdn.example.test';
    config.cdnUrl = undefined;
    user.current = { id: 'u1', name: 'Jane', photoUrl: 'profile-photos/u1/abc.png' };
    render(
      <TestWrapper>
        <ProfileMenu />
      </TestWrapper>
    );

    const img = screen.getByTestId('profile-menu-avatar').querySelector('img');
    expect(img?.getAttribute('src')).toBe('https://build-cdn.example.test/profile-photos/u1/abc.png');
  });

  // Joy's Avatar latches on a failed load of an unchanged src; only a remount re-requests it.
  it('remounts the avatar when avatarVersion bumps, even with the same photo', () => {
    user.current = { id: 'u1', name: 'Jane', photoUrl: 'profile-photos/u1/abc.png' };
    const view = render(
      <TestWrapper>
        <ProfileMenu />
      </TestWrapper>
    );
    const before = screen.getByTestId('profile-menu-avatar');

    user.avatarVersion = 1;
    view.rerender(
      <TestWrapper>
        <ProfileMenu />
      </TestWrapper>
    );

    const after = screen.getByTestId('profile-menu-avatar');
    expect(after).not.toBe(before);
    expect(after.querySelector('img')?.getAttribute('src')).toBe('https://cdn.example.test/profile-photos/u1/abc.png');
  });
});

describe('closeSideNavOnOverlay', () => {
  it('closes the overlay sidenav on phone and tablet navigation', () => {
    const setOpenSideNav = vi.fn();

    closeSideNavOnOverlay(true, setOpenSideNav);

    expect(setOpenSideNav).toHaveBeenCalledWith(false);
  });

  it('leaves the desktop sidenav state unchanged', () => {
    const setOpenSideNav = vi.fn();

    closeSideNavOnOverlay(false, setOpenSideNav);

    expect(setOpenSideNav).not.toHaveBeenCalled();
  });
});

describe('ProfileMenu - Admin entry', () => {
  afterEach(() => {
    user.current = { id: 'u1', name: 'Jane' };
  });

  it.each([
    ['an admin', { isAdmin: true }, true],
    ['a delegate with a tab to open', { isAdmin: false, adminPermissions: ['settings:manage'] }, true],
    ['a delegate whose permissions open no tab', { isAdmin: false, adminPermissions: ['users:impersonate'] }, false],
    ['a user with no admin role', { isAdmin: false }, false],
  ])('is shown to %s', (_case, role, shown) => {
    user.current = { id: 'u1', name: 'Jane', ...role };
    render(
      <TestWrapper>
        <ProfileMenu />
      </TestWrapper>
    );
    fireEvent.click(screen.getByTestId('profile-menu-card'));

    expect(screen.queryByTestId('profile-menu-admin') !== null).toBe(shown);
  });
});

describe('ProfileMenu - Cookie settings', () => {
  const TRACKER_ENV = ['NEXT_PUBLIC_GA_MEASUREMENT_ID', 'NEXT_PUBLIC_REDDIT_PIXEL_ID', 'NEXT_PUBLIC_META_PIXEL_ID'];

  beforeEach(() => {
    for (const name of TRACKER_ENV) vi.stubEnv(name, '');
    useCookieSettings.setState({ isOpen: false });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const openMoreFlyout = () => {
    render(
      <TestWrapper>
        <ProfileMenu />
      </TestWrapper>
    );
    fireEvent.click(screen.getByTestId('profile-menu-card'));
    fireEvent.click(screen.getByTestId('profile-menu-more'));
  };

  it('reopens the consent banner from the More flyout and closes the menu', () => {
    vi.stubEnv('NEXT_PUBLIC_META_PIXEL_ID', 'test-id');
    openMoreFlyout();

    fireEvent.click(screen.getByTestId('profile-more-cookie-settings'));

    expect(useCookieSettings.getState().isOpen).toBe(true);
    expect(screen.queryByTestId('profile-menu-panel')).not.toBeInTheDocument();
  });

  it('opens settings for attribution consent when no tracker is configured', () => {
    openMoreFlyout();

    expect(screen.getByTestId('profile-more-terms')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('profile-more-cookie-settings'));
    expect(useCookieSettings.getState().isOpen).toBe(true);
  });
});

describe('ProfileMenu - API Docs', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('opens the same-origin API docs in a new tab and closes the menu', () => {
    // openExternalLinkByKey opens via a transient anchor click.
    const clicked: HTMLAnchorElement[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push(this);
    });
    render(
      <TestWrapper>
        <ProfileMenu />
      </TestWrapper>
    );
    fireEvent.click(screen.getByTestId('profile-menu-card'));
    fireEvent.click(screen.getByTestId('profile-menu-more'));

    fireEvent.click(screen.getByTestId('profile-more-api-docs'));

    expect(clicked).toHaveLength(1);
    expect(clicked[0].getAttribute('href')).toBe('/api/v1/docs');
    expect(clicked[0].target).toBe('_blank');
    expect(screen.queryByTestId('profile-menu-panel')).not.toBeInTheDocument();
  });
});

describe('ProfileMenu - About Us', () => {
  it('labels the row that opens the About page "About Us"', () => {
    render(
      <TestWrapper>
        <ProfileMenu />
      </TestWrapper>
    );
    fireEvent.click(screen.getByTestId('profile-menu-card'));
    fireEvent.click(screen.getByTestId('profile-menu-more'));

    expect(screen.getByTestId('profile-more-about')).toHaveTextContent('About Us');
    expect(enLocale.about.title).toBe('About Us');
  });
});

describe('ProfileMenu - billing rows open URL-addressable views', () => {
  beforeEach(() => {
    billing.openView.mockClear();
    analytics.mutate.mockClear();
    billing.creditsEnabled = true;
  });

  afterEach(() => {
    billing.creditsEnabled = false;
  });

  const openMenu = () => {
    render(
      <TestWrapper>
        <ProfileMenu />
      </TestWrapper>
    );
    fireEvent.click(screen.getByTestId('profile-menu-card'));
  };

  it('shows one Billing row and no separate Credits or Subscriptions rows', () => {
    openMenu();
    expect(screen.getByTestId('profile-menu-billing')).toHaveTextContent('Billing');
    expect(screen.queryByTestId('profile-menu-credits')).not.toBeInTheDocument();
    expect(screen.queryByTestId('profile-menu-subscriptions')).not.toBeInTheDocument();
  });

  it('hides the Billing row when enforceCredits is off', () => {
    billing.creditsEnabled = false;
    openMenu();
    expect(screen.getByTestId('profile-menu-panel')).toBeInTheDocument();
    expect(screen.queryByTestId('profile-menu-billing')).not.toBeInTheDocument();
  });

  it('keeps Inbox and Your feedback out of the top level, and Invite sits directly under Teams', () => {
    openMenu();
    fireEvent.click(screen.getByTestId('profile-menu-more'));
    expect(screen.queryByTestId('profile-more-inbox')).not.toBeInTheDocument();
    expect(screen.queryByTestId('profile-more-invite')).not.toBeInTheDocument();
    expect(screen.queryByTestId('profile-menu-feedback-rollup')).not.toBeInTheDocument();
    const teams = screen.getByTestId('profile-menu-teams');
    const invite = screen.getByTestId('profile-menu-invite');
    expect(invite).toHaveTextContent('Invite a friend');
    expect(teams.nextElementSibling).toBe(invite);
  });

  it('opens Billing through the URL without asking it to jump to a section', () => {
    openMenu();
    fireEvent.click(screen.getByTestId('profile-menu-billing'));
    expect(billing.openView).toHaveBeenCalledWith('credits', { focusSection: false });
    expect(analytics.mutate).toHaveBeenCalledWith({ type: UiNavigationEvents.MORE_CREDITS_CLICKED });
  });
});

describe('ProfileMenu - Send feedback', () => {
  beforeEach(() => {
    userSettings.updatePreferences.mockClear();
    userSettings.showHelp = false;
    billing.creditsEnabled = false;
  });

  const openMenu = () => {
    render(
      <TestWrapper>
        <ProfileMenu />
      </TestWrapper>
    );
    const trigger = screen.getByTestId('profile-menu-card');
    fireEvent.click(trigger);
    return trigger;
  };

  it('shows a top-level Send feedback row even when credits are disabled', () => {
    openMenu();
    expect(screen.getByTestId('profile-menu-send-feedback')).toHaveTextContent('Send Feedback');
  });

  it('sits directly after Billing when credits are enabled', () => {
    billing.creditsEnabled = true;
    openMenu();
    expect(screen.getByTestId('profile-menu-billing').nextElementSibling).toBe(
      screen.getByTestId('profile-menu-send-feedback')
    );
    billing.creditsEnabled = false;
  });

  it('offers no Tutorials row while core tutorials are switched off', () => {
    openMenu();
    expect(screen.queryByTestId('profile-menu-tutorials')).not.toBeInTheDocument();
  });

  it('offers Tutorials once core tutorials are switched on, and opens the picker', () => {
    userSettings.tutorials = true;
    try {
      openMenu();
      fireEvent.click(screen.getByTestId('profile-menu-tutorials'));
      expect(useTutorialPicker.getState().open).toBe(true);
      expect(screen.queryByTestId('profile-menu-panel')).not.toBeInTheDocument();
    } finally {
      userSettings.tutorials = false;
      useTutorialPicker.setState({ open: false });
    }
  });

  it('opens the feedback form (set, never toggle) and closes the menu', () => {
    const trigger = openMenu();
    fireEvent.click(screen.getByTestId('profile-menu-send-feedback'));
    expect(userSettings.updatePreferences).toHaveBeenCalledTimes(1);
    expect(userSettings.updatePreferences).toHaveBeenCalledWith({ showHelp: true });
    expect(screen.queryByTestId('profile-menu-panel')).not.toBeInTheDocument();
    expect(document.activeElement).toBe(trigger);
  });

  it('still sets showHelp true when the feedback form is already open', () => {
    userSettings.showHelp = true;
    openMenu();
    fireEvent.click(screen.getByTestId('profile-menu-send-feedback'));
    expect(userSettings.updatePreferences).toHaveBeenCalledTimes(1);
    expect(userSettings.updatePreferences).toHaveBeenCalledWith({ showHelp: true });
  });
});

describe('ProfileMenu - keyboard', () => {
  beforeEach(() => {
    billing.openView.mockClear();
    billing.creditsEnabled = true;
  });

  afterEach(() => {
    billing.creditsEnabled = false;
  });

  const renderMenu = () =>
    render(
      <TestWrapper>
        <ProfileMenu />
      </TestWrapper>
    );

  const openByKeyboard = (key = 'Enter') => {
    renderMenu();
    const trigger = screen.getByTestId('profile-menu-card');
    trigger.focus();
    fireEvent.keyDown(trigger, { key });
    return trigger;
  };

  const panelItems = () =>
    Array.from(screen.getByTestId('profile-menu-panel').querySelectorAll<HTMLElement>('[role^="menuitem"]')).filter(
      el => el.closest('[role="menu"]') === screen.getByTestId('profile-menu-panel')
    );

  it('moves focus to the first item when it opens', () => {
    openByKeyboard();
    expect(document.activeElement).toBe(screen.getByTestId('profile-menu-profile'));
  });

  it('opens on ArrowUp with focus on the last item', () => {
    openByKeyboard('ArrowUp');
    expect(document.activeElement).toBe(screen.getByTestId('logout-btn'));
  });

  it('walks the items with the arrow keys and wraps', () => {
    openByKeyboard();
    const items = panelItems();
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(items[1]);
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'End' });
    expect(document.activeElement).toBe(items[items.length - 1]);
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(items[0]);
  });

  it('keeps every item out of the Tab order', () => {
    openByKeyboard();
    for (const item of panelItems()) expect(item.tabIndex).toBe(-1);
  });

  it('closes on Escape and returns focus to the trigger', () => {
    const trigger = openByKeyboard();
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Escape' });
    expect(screen.queryByTestId('profile-menu-panel')).not.toBeInTheDocument();
    expect(document.activeElement).toBe(trigger);
  });

  it('closes on Tab instead of walking the page behind it', () => {
    const trigger = openByKeyboard();
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Tab' });
    expect(screen.queryByTestId('profile-menu-panel')).not.toBeInTheDocument();
    expect(document.activeElement).toBe(trigger);
  });

  it('opens More with ArrowRight and closes it with Escape back onto More', () => {
    openByKeyboard();
    const more = screen.getByTestId('profile-menu-more');
    more.focus();
    fireEvent.keyDown(more, { key: 'ArrowRight' });
    expect(more.getAttribute('aria-expanded')).toBe('true');
    expect(document.activeElement).toBe(screen.getByTestId('profile-more-about'));
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Escape' });
    expect(screen.queryByTestId('profile-menu-more-flyout')).not.toBeInTheDocument();
    expect(screen.getByTestId('profile-menu-panel')).toBeInTheDocument();
    expect(document.activeElement).toBe(more);
  });

  it('hands focus to the trigger before opening a dialog, so the dialog can restore it', () => {
    const trigger = openByKeyboard();
    let focusedWhenOpened: Element | null = null;
    billing.openView.mockImplementationOnce(() => {
      focusedWhenOpened = document.activeElement;
    });
    fireEvent.click(screen.getByTestId('profile-menu-billing'));
    expect(focusedWhenOpened).toBe(trigger);
  });
});

describe('ProfileMenu - More placement by available room', () => {
  // The drawer's right edge at 100%: 21.5625rem less the footer's padding.
  const MENU_RIGHT_EDGE = 337;
  let notifyResize: () => void = () => {};

  const setLayout = (viewportWidth: number, textSize: number) => {
    document.documentElement.style.fontSize = `${(16 * textSize) / 100}px`;
    vi.stubGlobal('innerWidth', viewportWidth);
  };

  beforeEach(() => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
      () =>
        ({ right: (MENU_RIGHT_EDGE * parseFloat(document.documentElement.style.fontSize)) / 16 }) as unknown as DOMRect
    );
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: () => void) {
          notifyResize = callback;
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.documentElement.style.fontSize = '';
  });

  const openMore = () => {
    render(
      <TestWrapper>
        <ProfileMenu />
      </TestWrapper>
    );
    fireEvent.click(screen.getByTestId('profile-menu-card'));
    fireEvent.click(screen.getByTestId('profile-menu-more'));
    return screen.getByTestId('profile-menu-more-flyout');
  };

  it.each([
    { viewportWidth: 768, textSize: 100, position: 'absolute' },
    { viewportWidth: 768, textSize: 150, position: 'static' },
    { viewportWidth: 1280, textSize: 150, position: 'absolute' },
  ])('is $position at $viewportWidth px and $textSize% text', ({ viewportWidth, textSize, position }) => {
    setLayout(viewportWidth, textSize);
    expect(openMore()).toHaveStyle({ position });
  });

  it('moves inline when the text size grows while the menu is open', () => {
    setLayout(768, 100);
    const flyout = openMore();
    expect(flyout).toHaveStyle({ position: 'absolute' });

    setLayout(768, 150);
    act(() => notifyResize());
    expect(flyout).toHaveStyle({ position: 'static' });
    expect(screen.getByTestId('profile-menu-panel')).toHaveStyle({ overflowY: 'auto' });
  });
});

describe.each([
  { width: 'phone', phone: true },
  { width: 'desktop', phone: false },
])('ProfileMenu - More placement on $width', ({ phone }) => {
  beforeEach(() => {
    viewport.phone = phone;
  });

  afterEach(() => {
    viewport.phone = false;
  });

  const openMore = () => {
    render(
      <TestWrapper>
        <ProfileMenu />
      </TestWrapper>
    );
    const trigger = screen.getByTestId('profile-menu-card');
    trigger.focus();
    fireEvent.keyDown(trigger, { key: 'Enter' });
    const more = screen.getByTestId('profile-menu-more');
    more.focus();
    return more;
  };

  it(phone ? 'expands inline under More instead of beside the panel' : 'opens beside the panel', () => {
    fireEvent.click(openMore());
    const flyout = screen.getByTestId('profile-menu-more-flyout');
    if (phone) {
      expect(flyout).toHaveStyle({ position: 'static' });
      expect(flyout).not.toHaveStyle({ left: 'calc(100% + 16px)' });
    } else {
      expect(flyout).toHaveStyle({ position: 'absolute', left: 'calc(100% + 16px)' });
    }
    expect(screen.getByTestId('profile-menu-panel')).toContainElement(flyout);
    for (const id of ['about', 'terms', 'cookie-settings', 'api-keys', 'feedback', 'api-docs', 'changelog']) {
      expect(flyout).toContainElement(screen.getByTestId(`profile-more-${id}`));
    }
  });

  it(`caps the panel above the cookie bar and scrolls ${phone ? 'all of it' : 'the rows above More'}`, () => {
    openMore();
    const panel = screen.getByTestId('profile-menu-panel');
    expect(panel).toHaveStyle({ maxHeight: 'calc(calc(100dvh - var(--cookie-banner-height, 0px)) - 96px)' });
    const rows = screen.getByTestId('profile-menu-scroll');
    if (phone) {
      expect(panel).toHaveStyle({ overflowY: 'auto' });
    } else {
      // A scrolling ancestor would clip the flyout that opens beside the panel.
      expect(getComputedStyle(panel).overflowY).not.toBe('auto');
      expect(rows).toHaveStyle({ overflowY: 'auto' });
      expect(rows).not.toContainElement(screen.getByTestId('profile-menu-more'));
    }
  });

  it('opens with Enter or ArrowRight and closes with ArrowLeft or Escape back onto More', () => {
    const more = openMore();
    fireEvent.keyDown(more, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(screen.getByTestId('profile-more-about'));
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'ArrowLeft' });
    expect(screen.queryByTestId('profile-menu-more-flyout')).not.toBeInTheDocument();
    expect(document.activeElement).toBe(more);

    fireEvent.keyDown(more, { key: 'Enter' });
    expect(document.activeElement).toBe(screen.getByTestId('profile-more-about'));
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Escape' });
    expect(screen.queryByTestId('profile-menu-more-flyout')).not.toBeInTheDocument();
    expect(screen.getByTestId('profile-menu-panel')).toBeInTheDocument();
    expect(document.activeElement).toBe(more);
  });
});

describe('ProfileMenu - focus after navigating', () => {
  beforeEach(() => {
    router.navigate.mockClear();
  });

  const openMenu = () => {
    render(
      <TestWrapper>
        <ProfileMenu />
      </TestWrapper>
    );
    fireEvent.click(screen.getByTestId('profile-menu-card'));
  };

  it('keeps focus on the account card when the target is the page already open (Connections on /integrations)', () => {
    router.pathname = '/integrations';
    openMenu();
    fireEvent.click(screen.getByTestId('profile-menu-connections'));
    expect(router.navigate).toHaveBeenCalledWith({ to: '/integrations', search: { source: 'profile_menu' } });
    expect(screen.queryByTestId('profile-menu-panel')).not.toBeInTheDocument();
    expect(document.activeElement).toBe(screen.getByTestId('profile-menu-card'));
  });

  it('keeps focus on the account card for Profile when already on /profile', () => {
    router.pathname = '/profile';
    openMenu();
    fireEvent.click(screen.getByTestId('profile-menu-profile'));
    expect(document.activeElement).toBe(screen.getByTestId('profile-menu-card'));
  });

  it('leaves focus for the layout to move to the new heading when the pathname changes', () => {
    router.pathname = '/new';
    openMenu();
    fireEvent.click(screen.getByTestId('profile-menu-profile'));
    expect(router.navigate).toHaveBeenCalledWith({ to: '/profile' });
    expect(screen.queryByTestId('profile-menu-panel')).not.toBeInTheDocument();
    expect(document.activeElement).toBe(document.body);
  });

  it('opens the Connections page, attributed to this menu, and closes the menu', () => {
    router.pathname = '/new';
    openMenu();
    fireEvent.click(screen.getByTestId('profile-menu-connections'));
    expect(router.navigate).toHaveBeenCalledWith({ to: '/integrations', search: { source: 'profile_menu' } });
    expect(screen.queryByTestId('profile-menu-panel')).not.toBeInTheDocument();
  });
});

describe('ProfileMenu - desktop app link', () => {
  beforeEach(() => {
    router.pathname = '/new';
    router.navigate.mockClear();
  });

  afterEach(() => {
    desktopPromo.enabled = false;
    preferenceArena.enabled = false;
  });

  const openMenu = () => {
    render(
      <TestWrapper>
        <ProfileMenu />
      </TestWrapper>
    );
    fireEvent.click(screen.getByTestId('profile-menu-card'));
  };

  it('opens the desktop download page and closes the menu', () => {
    desktopPromo.enabled = true;
    openMenu();
    fireEvent.click(screen.getByTestId('profile-menu-desktop-app'));
    expect(router.navigate).toHaveBeenCalledWith({ to: '/desktop' });
    expect(screen.queryByTestId('profile-menu-panel')).not.toBeInTheDocument();
  });

  it('is absent when the deployment turned the desktop promo off', () => {
    openMenu();
    expect(screen.getByTestId('profile-menu-panel')).toBeInTheDocument();
    expect(screen.queryByTestId('profile-menu-desktop-app')).not.toBeInTheDocument();
  });

  it('opens the preference arena when the deployment enabled it', () => {
    preferenceArena.enabled = true;
    openMenu();
    fireEvent.click(screen.getByTestId('profile-menu-arena'));
    expect(router.navigate).toHaveBeenCalledWith({ to: '/arena' });
  });

  it('hides the preference arena row while the flag is off', () => {
    openMenu();
    expect(screen.queryByTestId('profile-menu-arena')).not.toBeInTheDocument();
  });
});

describe('ProfileMenu - Connections', () => {
  beforeEach(() => {
    router.pathname = '/new';
    router.navigate.mockClear();
  });

  const openMenu = () => {
    render(
      <TestWrapper>
        <ProfileMenu />
      </TestWrapper>
    );
    fireEvent.click(screen.getByTestId('profile-menu-card'));
  };

  it('shows one Connections row in place of the separate Integrations and API Keys rows', () => {
    openMenu();
    expect(screen.getByTestId('profile-menu-connections')).toHaveTextContent('Connections');
    expect(screen.queryByTestId('profile-menu-integrations')).not.toBeInTheDocument();
    expect(screen.queryByTestId('profile-menu-api-keys')).not.toBeInTheDocument();
  });

  it('explains the Connections row in a tooltip on hover', async () => {
    openMenu();
    fireEvent.mouseOver(screen.getByTestId('profile-menu-connections'));
    expect(
      await screen.findByText('Integrations like Google Drive and Slack, plus API keys for your own code')
    ).toBeInTheDocument();
  });

  it('attaches the tooltip as a description on the menu item rather than a wrapper', async () => {
    openMenu();
    const row = screen.getByTestId('profile-menu-connections');
    expect(row).toHaveAttribute('role', 'menuitem');
    // The tooltip text must not become the row's accessible name on a role-less wrapper.
    expect(
      screen.queryByLabelText('Integrations like Google Drive and Slack, plus API keys for your own code')
    ).not.toBeInTheDocument();

    fireEvent.mouseOver(row);
    await screen.findByText('Integrations like Google Drive and Slack, plus API keys for your own code');
    expect(row).toHaveAttribute('aria-describedby');
  });

  it('lists API Keys, Your feedback, then API Docs in More and opens the API Keys tab', () => {
    openMenu();
    fireEvent.click(screen.getByTestId('profile-menu-more'));
    const keys = screen.getByTestId('profile-more-api-keys');
    const feedback = screen.getByTestId('profile-more-feedback');
    expect(keys.nextElementSibling).toBe(feedback);
    expect(feedback.nextElementSibling).toBe(screen.getByTestId('profile-more-api-docs'));

    fireEvent.click(keys);
    expect(router.navigate).toHaveBeenCalledWith({
      to: '/integrations',
      search: { tab: 'api-keys' },
    });
    expect(screen.queryByTestId('profile-menu-panel')).not.toBeInTheDocument();
  });

  it('opens the personal feedback rollup with the default window from More', () => {
    openMenu();
    fireEvent.click(screen.getByTestId('profile-menu-more'));
    const feedback = screen.getByTestId('profile-more-feedback');
    expect(feedback).toHaveTextContent('Your feedback');

    fireEvent.click(feedback);
    expect(router.navigate).toHaveBeenCalledWith({
      to: '/feedback/rollup',
      search: defaultFeedbackRollupWindow(),
    });
    expect(screen.queryByTestId('profile-menu-panel')).not.toBeInTheDocument();
  });
});

describe('ProfileMenu - roles and keyboard details', () => {
  const renderMenu = () =>
    render(
      <TestWrapper>
        <ProfileMenu />
      </TestWrapper>
    );

  const openByKeyboard = () => {
    renderMenu();
    const trigger = screen.getByTestId('profile-menu-card');
    trigger.focus();
    fireEvent.keyDown(trigger, { key: 'Enter' });
    return trigger;
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('exposes the theme toggles as a checked/unchecked menuitemradio pair', () => {
    openByKeyboard();
    const dark = screen.getByRole('menuitemradio', { name: 'Dark mode' });
    const light = screen.getByRole('menuitemradio', { name: 'Light mode' });
    expect([dark.getAttribute('aria-checked'), light.getAttribute('aria-checked')].sort()).toEqual(['false', 'true']);
  });

  it('closes on Shift+Tab and returns focus to the trigger', () => {
    const trigger = openByKeyboard();
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Tab', shiftKey: true });
    expect(screen.queryByTestId('profile-menu-panel')).not.toBeInTheDocument();
    expect(document.activeElement).toBe(trigger);
  });

  it('moves to the first item on Home', () => {
    openByKeyboard();
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'End' });
    expect(document.activeElement).toBe(screen.getByTestId('logout-btn'));
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Home' });
    expect(document.activeElement).toBe(screen.getByTestId('profile-menu-profile'));
  });

  it('closes the More flyout on ArrowLeft and puts focus back on More', () => {
    openByKeyboard();
    const more = screen.getByTestId('profile-menu-more');
    more.focus();
    fireEvent.keyDown(more, { key: 'ArrowRight' });
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'ArrowLeft' });
    expect(screen.queryByTestId('profile-menu-more-flyout')).not.toBeInTheDocument();
    expect(screen.getByTestId('profile-menu-panel')).toBeInTheDocument();
    expect(document.activeElement).toBe(more);
  });

  it('moves into an already-open More flyout on ArrowRight', () => {
    openByKeyboard();
    const more = screen.getByTestId('profile-menu-more');
    fireEvent.click(more);
    more.focus();
    expect(more.getAttribute('aria-expanded')).toBe('true');
    fireEvent.keyDown(more, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(screen.getByTestId('profile-more-about'));
  });

  it('hands focus to the trigger before a non-billing row opens a new tab', () => {
    const trigger = openByKeyboard();
    let focusedWhenOpened: Element | null = null;
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {
      focusedWhenOpened = document.activeElement;
    });
    fireEvent.click(screen.getByTestId('profile-menu-more'));
    fireEvent.click(screen.getByTestId('profile-more-changelog'));
    expect(focusedWhenOpened).toBe(trigger);
  });
});

describe('ProfileMenu - System status', () => {
  afterEach(() => {
    statusLink.href = null;
    vi.restoreAllMocks();
  });

  const openMoreFlyout = () => {
    render(
      <TestWrapper>
        <ProfileMenu />
      </TestWrapper>
    );
    fireEvent.click(screen.getByTestId('profile-menu-card'));
    fireEvent.click(screen.getByTestId('profile-menu-more'));
  };

  it('opens the status page in a new tab and closes the menu', () => {
    statusLink.href = 'https://status.example.com';
    const clicked: HTMLAnchorElement[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push(this);
    });
    openMoreFlyout();
    fireEvent.click(screen.getByTestId('profile-more-status'));
    expect(clicked).toHaveLength(1);
    expect(clicked[0].getAttribute('href')).toBe('https://status.example.com');
    expect(clicked[0].target).toBe('_blank');
    expect(screen.queryByTestId('profile-menu-panel')).not.toBeInTheDocument();
  });

  it('is absent while no status page is served', () => {
    openMoreFlyout();
    expect(screen.getByTestId('profile-more-changelog')).toBeInTheDocument();
    expect(screen.queryByTestId('profile-more-status')).not.toBeInTheDocument();
  });
});

describe('ProfileMenu - Hearth', () => {
  afterEach(() => {
    features.enabled.clear();
  });

  const openMoreFlyout = () => {
    render(
      <TestWrapper>
        <ProfileMenu />
      </TestWrapper>
    );
    fireEvent.click(screen.getByTestId('profile-menu-card'));
    fireEvent.click(screen.getByTestId('profile-menu-more'));
  };

  it('opens Hearth from the More flyout when its flag is on', () => {
    features.enabled.add('enableHearth');
    router.pathname = '/new';
    openMoreFlyout();
    fireEvent.click(screen.getByTestId('profile-more-hearth'));
    expect(router.navigate).toHaveBeenCalledWith({ to: '/hearth' });
  });

  it('hides Hearth when its flag is off', () => {
    openMoreFlyout();
    expect(screen.queryByTestId('profile-more-hearth')).not.toBeInTheDocument();
  });
});

describe('ProfileMenu - active account', () => {
  const personal = { id: 'u1', name: 'Jane (Personal)', personal: true, credits: 10 };
  const team = { id: 'org1', name: 'Acme & Co', personal: false, credits: 500 };

  afterEach(() => {
    accountsState.accounts = [];
    accountsState.selectedAccount = null;
    accountsState.refetchOrganizations.mockClear();
  });

  const renderMenu = () =>
    render(
      <TestWrapper>
        <ProfileMenu />
      </TestWrapper>
    );

  it('names the active team on the card', () => {
    accountsState.accounts = [personal, team];
    accountsState.selectedAccount = team;
    renderMenu();

    const active = screen.getByTestId('profile-menu-active-account');
    expect(active).toHaveTextContent('Acme & Co');
    expect(active).toHaveTextContent('(Team)');
  });

  it('labels the personal account as Personal', () => {
    accountsState.accounts = [personal, team];
    accountsState.selectedAccount = personal;
    renderMenu();

    expect(screen.getByTestId('profile-menu-active-account')).toHaveTextContent('Personal');
    expect(screen.getByTestId('profile-menu-card')).not.toHaveTextContent('(Team)');
  });

  it('refetches account balances each time the menu opens', () => {
    renderMenu();
    expect(accountsState.refetchOrganizations).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('profile-menu-card'));
    expect(accountsState.refetchOrganizations).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId('profile-menu-card'));
    fireEvent.click(screen.getByTestId('profile-menu-card'));
    expect(accountsState.refetchOrganizations).toHaveBeenCalledTimes(2);
  });
});
