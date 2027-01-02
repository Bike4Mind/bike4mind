import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, within, waitFor, act, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import { CURRENT_POLICY_VERSION, USERNAME_RULES_MESSAGE } from '@bike4mind/common';
import en from '@client/app/locales/en.json';
import { ExternalLinks } from '@client/app/utils/externalLinks';
import { FIRST_SIGNUP_SESSION_KEY } from '@client/app/utils/firstSignupSession';
import { useCookieSettings } from '@client/app/components/CookieConsentBanner';

const mockLogEvent = vi.hoisted(() => vi.fn());
vi.mock('@client/app/hooks/data/analytics', () => ({ useLogEvent: () => ({ mutate: mockLogEvent }) }));
import MultiStepLogin from './MultiStepLogin';

type MfaHookOptions = {
  onComplete: (result: unknown) => void;
  onCancel?: (mode: 'verify' | 'setup') => void;
};

// Factory-safe mock handles (vi.mock is hoisted above imports).
const mocks = vi.hoisted(() => ({
  publicConfig: {
    data: { allowTrustedDevices: true } as { allowTrustedDevices: boolean; supportEmail?: string } | undefined,
    isLoading: false,
    isPending: false,
  },
  sendOTC: vi.fn(),
  formToken: { data: 'form-tok-1' as string | undefined, refetch: vi.fn() },
  verifyOTC: vi.fn(),
  startOAuthSignIn: vi.fn(),
  setCurrentUser: vi.fn(),
  trackSignupConversion: vi.fn(),
  applyRedirect: vi.fn(),
  navigate: vi.fn(),
  routerState: { pathname: '/login' },
  // Mutable so the "already logged in" tests can vary the session state. Not reset by
  // vi.clearAllMocks() (it only touches mock fns) - each describe's beforeEach resets these.
  userState: { currentUser: null as unknown },
  accessTokenState: {
    accessToken: null as string | null,
    setVerifiedSession: vi.fn(),
    resetTokens: vi.fn(),
    setMfaPendingTokens: vi.fn(),
    forceLogoutTokens: vi.fn(),
  },
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), dismiss: vi.fn() },
  mfa: { options: null as MfaHookOptions | null, begin: vi.fn() },
  // Empty for every suite but the Cookie settings one, so the legal sentence stays hidden and
  // the checkbox's Privacy Policy link is the only one on the page.
  websiteUrl: '',
}));

vi.mock('@client/app/hooks/data/auth', async () => {
  const { useState } = await vi.importActual<typeof import('react')>('react');
  return {
    useSignupBotFields: () => {
      const [honeypot, setHoneypot] = useState('');
      return {
        botFields: { formToken: mocks.formToken.data, formExtra: honeypot },
        honeypotProps: { value: honeypot, onChange: setHoneypot },
      };
    },
    useSendOTC: () => ({ mutateAsync: mocks.sendOTC, isPending: false }),
    // Mirrors the real mutation: isPending is true while the call is in flight, so the code input is disabled then.
    useVerifyOTC: () => {
      const [isPending, setIsPending] = useState(false);
      const mutateAsync = async (...args: unknown[]) => {
        setIsPending(true);
        try {
          return await mocks.verifyOTC(...args);
        } finally {
          setIsPending(false);
        }
      };
      return { mutateAsync, isPending };
    },
    useStartOAuthSignIn: () => mocks.startOAuthSignIn,
  };
});
vi.mock('./AccountSuspendedNotice', () => ({
  AccountSuspendedNotice: ({ category }: { category: string }) => (
    <div data-testid="account-suspended-notice">{category}</div>
  ),
}));
vi.mock('@client/app/contexts/UserContext', () => ({
  useUser: () => ({ setCurrentUser: mocks.setCurrentUser, currentUser: mocks.userState.currentUser }),
}));
vi.mock('@client/app/hooks/useAccessToken', () => ({
  // Apply the selector so `useAccessToken(s => s.accessToken)` returns the token, not the
  // whole state object; bare `getState()` calls still get the full state.
  useAccessToken: Object.assign(
    (selector?: (s: typeof mocks.accessTokenState) => unknown) =>
      selector ? selector(mocks.accessTokenState) : mocks.accessTokenState,
    { getState: () => mocks.accessTokenState }
  ),
}));
vi.mock('@client/app/hooks/useMfaChallenge', () => ({
  useMfaChallenge: (options: MfaHookOptions) => {
    mocks.mfa.options = options;
    return { begin: mocks.mfa.begin, modalProps: { open: false } };
  },
}));
vi.mock('./common/MFAModal', () => ({ default: () => null }));
vi.mock('@client/app/hooks/data/mfa', () => ({
  useVerifyMFA: () => ({ mutateAsync: vi.fn() }),
  useSetupMFA: () => ({ mutateAsync: vi.fn() }),
  useVerifyMFASetup: () => ({ mutateAsync: vi.fn() }),
}));
vi.mock('@client/app/hooks/data/passkeys', () => ({
  useVerifyPasskeyMFA: () => ({ mutateAsync: vi.fn(), isPending: false }),
  describePasskeyMfaError: () => 'Passkey verification failed',
  passkeysSupported: () => false,
}));
vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => mocks.navigate,
  useRouter: () => ({ history: { location: { pathname: mocks.routerState.pathname } } }),
}));
// finishLogin calls applyRedirect(router.history, ...); stub it so the empty history is inert.
vi.mock('@client/app/utils/authRedirect', async importOriginal => ({
  ...(await importOriginal<typeof import('@client/app/utils/authRedirect')>()),
  applyRedirect: mocks.applyRedirect,
  appendRedirectTo: (url: string) => url,
}));
const premiumNav = vi.hoisted(() => ({ items: [] as import('@client/app/premiumContract').PremiumNavDescriptor[] }));
vi.mock('@client/app/premium-generated/premiumNavItems.generated', () => ({
  get premiumNavItems() {
    return premiumNav.items;
  },
}));
vi.mock('@client/app/utils/refreshCoordinator', () => ({ resetRefreshCoordinator: vi.fn() }));
vi.mock('@client/app/utils/signupConversion', () => ({ trackSignupConversion: mocks.trackSignupConversion }));
vi.mock('@client/app/hooks/useCommonStyles', () => ({
  useCommonStyles: () => ({ inputStyles: {}, dividerStyles: {} }),
}));
vi.mock('@client/app/hooks/useGetLogo', () => ({ default: () => '/logo.png' }));
vi.mock('@client/app/hooks/data/settings', () => ({
  useBrandingSettings: () => ({}),
  usePublicConfig: () => mocks.publicConfig,
}));
vi.mock('next/image', () => ({ default: () => null }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k }),
  Trans: ({ i18nKey }: { i18nKey?: string }) => i18nKey ?? null,
}));
vi.mock('sonner', () => ({ toast: mocks.toast }));
// A getter, because WEBSITE_URL is a module constant and the suite needs it both ways.
vi.mock('@client/config/general', async importOriginal => ({
  ...(await importOriginal<typeof import('@client/config/general')>()),
  get WEBSITE_URL() {
    return mocks.websiteUrl;
  },
}));

const appTheme = extendTheme({ ...getThemeConfig() });
const loginTree = (props: React.ComponentProps<typeof MultiStepLogin> = {}) => (
  <CssVarsProvider theme={appTheme}>
    <MultiStepLogin {...props} />
  </CssVarsProvider>
);
const renderLogin = (props: React.ComponentProps<typeof MultiStepLogin> = {}) => render(loginTree(props));

type User = ReturnType<typeof userEvent.setup>;

const textboxIn = (testId: string) => within(screen.getByTestId(testId)).getByRole('textbox');
const checkboxIn = (testId: string) => within(screen.getByTestId(testId)).getByRole('checkbox');

// Per-keystroke typing re-renders the whole login tree; no test here asserts per-keystroke behaviour.
const enterText = async (user: User, element: Element, text: string) => {
  await user.click(element);
  await user.paste(text);
};

// useJoinWaitlist passes the email as a history-state updater, never in the query string.
const expectWaitlistNavigation = (source: string, email: string | undefined) => {
  expect(mocks.navigate).toHaveBeenCalledWith(
    expect.objectContaining({ to: '/subscribe', search: { source }, state: expect.any(Function) })
  );
  const [{ state }] = mocks.navigate.mock.lastCall as [{ state: (prev: { key: string }) => unknown }];
  expect(state({ key: 'k' })).toEqual({ key: 'k', waitlistEmail: email });
};

// Drives the flow from the email step to the register-username step (email -> code ->
// registrationRequired). Assumes mocks.verifyOTC's FIRST call resolves registrationRequired.
const advanceToUsernameStep = async (user: User, email = 'new@test.com') => {
  await enterText(user, textboxIn('login-email-input'), email);
  await user.click(screen.getByTestId('login-continue-btn'));
  const otcInput = within(await screen.findByTestId('login-otc-input')).getByRole('textbox');
  await enterText(user, otcInput, '12345678');
  await user.click(screen.getByTestId('login-verify-btn'));
  await screen.findByTestId('login-register-username-input');
};

// The AUP/ToS + 18+ checkboxes gate the Create account button.
const acceptInlinePolicies = async (user: User) => {
  await user.click(checkboxIn('login-register-aup-tos-checkbox'));
  await user.click(checkboxIn('login-register-age-checkbox'));
};

describe('MultiStepLogin \u2014 inline registration (new-user branch)', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    mocks.userState.currentUser = null;
    mocks.accessTokenState.accessToken = null;
    mocks.sendOTC.mockResolvedValue({ pendingToken: 'ptok-1' });
    // Strategy check for a passwordless email - no SSO redirect.
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ requiresRedirect: false }),
    }) as unknown as typeof fetch;
  });

  it('links invite-only visitors to the registration form', async () => {
    renderLogin({ enableRegister: false });
    expect(screen.getByTestId('signup-text')).toHaveTextContent('Have an invite code?');
    await userEvent.setup().click(screen.getByTestId('signup-text'));
    expect(mocks.navigate).toHaveBeenCalledWith({ to: '/register', search: undefined });
  });

  it('offers invite-only visitors the waitlist with their typed email', async () => {
    const user = userEvent.setup();
    renderLogin({ enableRegister: false });

    await enterText(user, textboxIn('login-email-input'), ' new@test.com ');
    await user.click(screen.getByTestId('login-join-waitlist-link'));

    expectWaitlistNavigation('login_signup_closed', 'new@test.com');
  });

  it('hides the waitlist link when registration is open', () => {
    renderLogin({ enableRegister: true });
    expect(screen.queryByTestId('login-join-waitlist-link')).not.toBeInTheDocument();
  });

  it('turns an email-code signup refusal into a waitlist action carrying the verified email', async () => {
    const user = userEvent.setup();
    mocks.verifyOTC.mockResolvedValueOnce({
      registrationRequired: true,
      registrationAllowed: false,
      email: 'new@test.com',
      pendingToken: 'ptok-closed',
    });
    renderLogin({ enableRegister: false });

    await enterText(user, textboxIn('login-email-input'), 'new@test.com');
    await user.click(screen.getByTestId('login-continue-btn'));
    await enterText(user, within(await screen.findByTestId('login-otc-input')).getByRole('textbox'), '12345678');
    await user.click(screen.getByTestId('login-verify-btn'));

    await waitFor(() => expect(mocks.toast.error).toHaveBeenCalledWith('auth.registrationClosed', expect.anything()));
    const [, options] = mocks.toast.error.mock.calls[0];
    expect(options.action.label).toBe('auth.joinWaitlist');
    options.action.onClick();
    expectWaitlistNavigation('login_signup_closed', 'new@test.com');
  });

  it('lets keyboard users open invite-only registration', async () => {
    const user = userEvent.setup();
    renderLogin({ enableRegister: false });
    const signup = screen.getByTestId('signup-text');
    expect(signup.tagName).toBe('BUTTON');
    expect(signup).toHaveAttribute('type', 'button');
    for (let tabCount = 0; tabCount < 10 && document.activeElement !== signup; tabCount += 1) {
      await user.tab();
    }
    expect(signup).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(mocks.navigate).toHaveBeenCalledWith({ to: '/register', search: undefined });
    expect(mocks.sendOTC).not.toHaveBeenCalled();
  });

  it('hydrates currentUser with a FLAT user (not the nested {user} wrapper) after inline registration', async () => {
    const user = userEvent.setup();
    // 1st verify (code) -> email has no account yet; 2nd verify (with username) -> registration.
    mocks.verifyOTC
      .mockResolvedValueOnce({ registrationRequired: true, email: 'new@test.com', pendingToken: 'ptok-2' })
      .mockResolvedValueOnce({
        // Server returns the user NESTED under `user` for registration (unlike the flat login shape).
        user: { id: 'new-1', email: 'new@test.com', username: 'newbie', tags: [] },
        accessToken: 'atk',
        refreshToken: 'rtk',
      });

    renderLogin();

    // Steps 1-2: email -> code -> registrationRequired; step 3: username + acceptance -> create
    await advanceToUsernameStep(user);
    await enterText(user, textboxIn('login-register-username-input'), 'newbie');
    await acceptInlinePolicies(user);
    await user.click(screen.getByTestId('login-register-username-btn'));

    await waitFor(() => expect(mocks.setCurrentUser).toHaveBeenCalled());

    const arg = mocks.setCurrentUser.mock.calls[0][0];
    // Regression guard: the user must be flattened, NOT the { user, accessToken } wrapper.
    expect(arg).toMatchObject({
      id: 'new-1',
      email: 'new@test.com',
      username: 'newbie',
      accessToken: 'atk',
    });
    expect(arg).not.toHaveProperty('user');
    expect(mocks.accessTokenState.setVerifiedSession).toHaveBeenCalledWith('atk');
    // The inline step must thread the abuse-gate fields into the verify call;
    // without them the server rejects every inline registration.
    expect(mocks.verifyOTC).toHaveBeenLastCalledWith(
      expect.objectContaining({
        username: 'newbie',
        pendingToken: 'ptok-2',
        acceptedPolicyVersion: CURRENT_POLICY_VERSION,
        ageAttestation: true,
      })
    );
    // Ad-conversion signal fires exactly once for the freshly created account.
    expect(mocks.trackSignupConversion).toHaveBeenCalledTimes(1);
    expect(mockLogEvent).toHaveBeenCalledWith({ type: 'policies_accepted', metadata: { path: 'inline_registration' } });
    expect(JSON.parse(localStorage.getItem(FIRST_SIGNUP_SESSION_KEY) as string).userId).toBe('new-1');
  });

  it('keeps Create account disabled until BOTH acceptance checkboxes are checked', async () => {
    const user = userEvent.setup();
    mocks.verifyOTC.mockResolvedValueOnce({
      registrationRequired: true,
      email: 'new@test.com',
      pendingToken: 'ptok-2',
    });

    renderLogin();
    await advanceToUsernameStep(user);
    await enterText(user, textboxIn('login-register-username-input'), 'newbie');

    const createBtn = screen.getByTestId('login-register-username-btn');
    expect(createBtn).toBeDisabled();

    await user.click(checkboxIn('login-register-aup-tos-checkbox'));
    expect(createBtn).toBeDisabled();

    await user.click(checkboxIn('login-register-age-checkbox'));
    expect(createBtn).toBeEnabled();
  });

  it('blocks form submission (Enter-key bypass) while the acceptance checkboxes are unchecked', async () => {
    const user = userEvent.setup();
    mocks.verifyOTC.mockResolvedValueOnce({
      registrationRequired: true,
      email: 'new@test.com',
      pendingToken: 'ptok-2',
    });

    renderLogin();
    await advanceToUsernameStep(user);
    const usernameInput = textboxIn('login-register-username-input');
    await enterText(user, usernameInput, 'newbie');

    // Enter-key implicit submission can bypass a disabled submit button in some browsers,
    // and acceptedPolicyVersion is sent unconditionally - submit the form directly to
    // exercise the handler-level acceptance guard.
    fireEvent.submit(usernameInput.closest('form')!);

    await waitFor(() => expect(mocks.toast.error).toHaveBeenCalled());
    // Only the code-verify call happened - no registration attempt without acceptance.
    expect(mocks.verifyOTC).toHaveBeenCalledTimes(1);
    expect(mocks.setCurrentUser).not.toHaveBeenCalled();
  });

  it('shows the username rules inline and makes no server call for an invalid username', async () => {
    const user = userEvent.setup();
    mocks.verifyOTC.mockResolvedValueOnce({
      registrationRequired: true,
      email: 'new@test.com',
      pendingToken: 'ptok-2',
    });

    renderLogin();
    await advanceToUsernameStep(user);
    await enterText(user, textboxIn('login-register-username-input'), '---');
    await user.click(checkboxIn('login-register-aup-tos-checkbox'));
    await user.click(checkboxIn('login-register-age-checkbox'));
    await user.click(screen.getByTestId('login-register-username-btn'));

    expect(await screen.findByTestId('login-register-username-error')).toHaveTextContent(USERNAME_RULES_MESSAGE);
    expect(mocks.verifyOTC).toHaveBeenCalledTimes(1);
  });

  it('retries with the RE-ISSUED pending token after a failed registration (nonce rotation)', async () => {
    const user = userEvent.setup();
    mocks.verifyOTC
      .mockResolvedValueOnce({ registrationRequired: true, email: 'new@test.com', pendingToken: 'ptok-2' })
      // Registration failure (e.g. username taken) - the server rotated the nonce and re-issued;
      // useVerifyOTC surfaces the fresh token on the thrown error.
      .mockRejectedValueOnce({ message: 'This username is already registered', pendingToken: 'ptok-3' })
      .mockResolvedValueOnce({
        user: { id: 'new-1', email: 'new@test.com', username: 'newbie2', tags: [] },
        accessToken: 'atk',
        refreshToken: 'rtk',
      });

    renderLogin();
    await advanceToUsernameStep(user);
    await enterText(user, textboxIn('login-register-username-input'), 'newbie');
    await acceptInlinePolicies(user);
    await user.click(screen.getByTestId('login-register-username-btn'));

    await waitFor(() => expect(mocks.toast.error).toHaveBeenCalledWith('This username is already registered'));
    expect(mocks.setCurrentUser).not.toHaveBeenCalled();

    // Retry with a different username: MUST carry the re-issued token - the original 'ptok-2'
    // no longer matches the rotated server-side nonce and would fail as "Invalid code."
    const usernameInput = textboxIn('login-register-username-input');
    await user.clear(usernameInput);
    await enterText(user, usernameInput, 'newbie2');
    await user.click(screen.getByTestId('login-register-username-btn'));

    await waitFor(() => expect(mocks.setCurrentUser).toHaveBeenCalled());
    expect(mocks.verifyOTC).toHaveBeenLastCalledWith(
      expect.objectContaining({ username: 'newbie2', pendingToken: 'ptok-3' })
    );
  });

  // Regression guard for #59: the ToS/AUP/Privacy links in the acceptance-checkbox label must
  // point at the right policy pages and open in a new tab. (The underlying bug - clicks landing
  // on the checkbox's transparent input overlay instead of the anchor - is a visual stacking-order
  // issue jsdom cannot reproduce, so it is verified in a browser, not here. See the fix: each Link
  // is raised above the overlay (which is zIndex: 1) with sx={{ position: 'relative', zIndex: 2 }}.)
  it('renders the policy links with the correct href, new-tab target, and rel', async () => {
    const user = userEvent.setup();
    mocks.verifyOTC.mockResolvedValueOnce({
      registrationRequired: true,
      email: 'new@test.com',
      pendingToken: 'ptok-2',
    });

    renderLogin();
    await advanceToUsernameStep(user);

    const cases: Array<[string, string]> = [
      ['Terms of Service', ExternalLinks.terms],
      ['Acceptable Use Policy', ExternalLinks.acceptableUse],
      ['Privacy Policy', ExternalLinks.privacy],
    ];
    for (const [name, href] of cases) {
      const link = screen.getByRole('link', { name });
      expect(link).toHaveAttribute('href', href);
      expect(link).toHaveAttribute('target', '_blank');
      expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    }
  });

  it('puts the numeric keypad and one-time-code hints on the code <input> itself', async () => {
    const user = userEvent.setup();
    renderLogin();

    await enterText(user, textboxIn('login-email-input'), 'new@test.com');
    await user.click(screen.getByTestId('login-continue-btn'));

    const otcInput = within(await screen.findByTestId('login-otc-input')).getByRole('textbox');
    expect(otcInput).toHaveAttribute('inputmode', 'numeric');
    expect(otcInput).toHaveAttribute('autocomplete', 'one-time-code');
  });

  it('takes an 8-digit code, and a legacy 6-digit one, but not a partial code', async () => {
    const user = userEvent.setup();
    mocks.verifyOTC.mockResolvedValueOnce({
      registrationRequired: true,
      email: 'new@test.com',
      pendingToken: 'ptok-2',
    });
    renderLogin();

    await enterText(user, textboxIn('login-email-input'), 'new@test.com');
    await user.click(screen.getByTestId('login-continue-btn'));

    const otcInput = within(await screen.findByTestId('login-otc-input')).getByRole('textbox');
    expect(otcInput).toHaveAttribute('placeholder', '00000000');
    const verifyBtn = screen.getByTestId('login-verify-btn');

    await user.click(otcInput);
    await user.paste('1234-5678 9');
    expect(otcInput).toHaveValue('12345678');
    expect(verifyBtn).not.toBeDisabled();

    await user.type(otcInput, '{backspace}');
    expect(verifyBtn).toBeDisabled();

    await user.type(otcInput, '{backspace}');
    expect(otcInput).toHaveValue('123456');
    expect(verifyBtn).not.toBeDisabled();
    await user.click(verifyBtn);

    await waitFor(() => expect(mocks.verifyOTC).toHaveBeenCalledWith(expect.objectContaining({ code: '123456' })));
  });

  it('completes partner signup when the server admits the verified email on an invite-only instance', async () => {
    const user = userEvent.setup();
    const email = 'new@partner.example';
    mocks.verifyOTC
      .mockResolvedValueOnce({
        registrationRequired: true,
        registrationAllowed: true,
        email,
        pendingToken: 'ptok-partner',
      })
      .mockResolvedValueOnce({ user: { id: 'partner-user', email, username: 'partner-user' }, accessToken: 'atk' });

    renderLogin({ enableRegister: false });
    await advanceToUsernameStep(user, email);
    await enterText(user, textboxIn('login-register-username-input'), 'partner-user');
    await acceptInlinePolicies(user);
    await user.click(screen.getByTestId('login-register-username-btn'));

    await waitFor(() => expect(mocks.setCurrentUser).toHaveBeenCalled());
    expect(mocks.verifyOTC).toHaveBeenLastCalledWith(
      expect.objectContaining({
        email,
        username: 'partner-user',
        pendingToken: 'ptok-partner',
        acceptedPolicyVersion: CURRENT_POLICY_VERSION,
        ageAttestation: true,
      })
    );
    expect(mocks.accessTokenState.setVerifiedSession).toHaveBeenCalledWith('atk');
    expect(mocks.toast.error).not.toHaveBeenCalled();
  });

  it('retries with the rotated token after registration is denied and a partner rule is enabled', async () => {
    const user = userEvent.setup();
    mocks.verifyOTC
      .mockResolvedValueOnce({
        registrationRequired: true,
        registrationAllowed: false,
        email: 'new@partner.example',
        pendingToken: 'ptok-denied',
      })
      .mockResolvedValueOnce({
        registrationRequired: true,
        registrationAllowed: true,
        email: 'new@partner.example',
        pendingToken: 'ptok-admitted',
      });
    renderLogin({ enableRegister: false });

    await enterText(user, textboxIn('login-email-input'), 'new@partner.example');
    await user.click(screen.getByTestId('login-continue-btn'));
    await enterText(user, within(await screen.findByTestId('login-otc-input')).getByRole('textbox'), '12345678');
    await user.click(screen.getByTestId('login-verify-btn'));
    await waitFor(() => expect(mocks.toast.error).toHaveBeenCalledWith('auth.registrationClosed', expect.anything()));

    await user.click(screen.getByTestId('login-verify-btn'));

    expect(await screen.findByTestId('login-register-username-input')).toBeInTheDocument();
    expect(mocks.verifyOTC).toHaveBeenLastCalledWith(expect.objectContaining({ pendingToken: 'ptok-denied' }));
  });

  it.each([
    [false, undefined],
    [false, false],
    [true, false],
  ])(
    'refuses username entry with enableRegister=%s and server admission=%s',
    async (enableRegister, registrationAllowed) => {
      const user = userEvent.setup();
      mocks.verifyOTC.mockResolvedValueOnce({
        registrationRequired: true,
        registrationAllowed,
        email: 'new@test.com',
        pendingToken: 'ptok-2',
      });

      renderLogin({ enableRegister });

      await enterText(user, textboxIn('login-email-input'), 'new@test.com');
      await user.click(screen.getByTestId('login-continue-btn'));

      const otcInput = within(await screen.findByTestId('login-otc-input')).getByRole('textbox');
      await enterText(user, otcInput, '12345678');
      await user.click(screen.getByTestId('login-verify-btn'));

      await waitFor(() => expect(mocks.toast.error).toHaveBeenCalledWith('auth.registrationClosed', expect.anything()));
      expect(mocks.toast.dismiss).toHaveBeenCalledWith('otc-code-sent');
      // Must NOT strand the user on the username step, and must not create a session.
      expect(screen.queryByTestId('login-register-username-input')).not.toBeInTheDocument();
      expect(mocks.setCurrentUser).not.toHaveBeenCalled();
    }
  );
});

// /login passes `allowOpenRegistration ?? false` before the public config loads, so on an open
// instance the invite/waitlist line flashed before "Register now" on a cold load.
describe('MultiStepLogin - code input focus after a failed verify', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    mocks.userState.currentUser = null;
    mocks.accessTokenState.accessToken = null;
    mocks.sendOTC.mockResolvedValue({ pendingToken: 'ptok-1' });
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ requiresRedirect: false }),
    }) as unknown as typeof fetch;
  });

  // A failing assertion must not leave queued rejections for the tests that follow.
  afterEach(() => {
    mocks.verifyOTC.mockReset();
  });

  const WRONG_CODE = '12345678';

  const reachCodeStep = async (user: User) => {
    await enterText(user, textboxIn('login-email-input'), 'person@test.com');
    await user.click(screen.getByTestId('login-continue-btn'));
    const input = within(await screen.findByTestId('login-otc-input')).getByRole('textbox') as HTMLInputElement;
    await enterText(user, input, WRONG_CODE);
    return input;
  };

  const expectCodeSelectedAndFocused = async (input: HTMLInputElement) => {
    await waitFor(() => expect(input).toHaveFocus());
    expect(input).toBeEnabled();
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(WRONG_CODE.length);
  };

  it('puts focus back on the code and selects it after a wrong code submitted with the button', async () => {
    const user = userEvent.setup();
    mocks.verifyOTC.mockRejectedValueOnce({ message: 'Invalid code. 2 attempts remaining.', pendingToken: 'ptok-2' });
    renderLogin();
    const input = await reachCodeStep(user);

    await user.click(screen.getByTestId('login-verify-btn'));

    await waitFor(() => expect(mocks.toast.error).toHaveBeenCalledWith('Invalid code. 2 attempts remaining.'));
    await expectCodeSelectedAndFocused(input);
    expect(screen.getByTestId('login-otc-input')).toBeInTheDocument();
  });

  it('puts focus back on the code and selects it after a wrong code submitted with Enter', async () => {
    const user = userEvent.setup();
    mocks.verifyOTC.mockRejectedValueOnce({ message: 'Invalid code. 1 attempt remaining.', pendingToken: 'ptok-2' });
    renderLogin();
    const input = await reachCodeStep(user);

    await user.keyboard('{Enter}');

    await waitFor(() => expect(mocks.toast.error).toHaveBeenCalledWith('Invalid code. 1 attempt remaining.'));
    await expectCodeSelectedAndFocused(input);
  });

  it('waits for the code input to be enabled again before refocusing it', async () => {
    const user = userEvent.setup();
    let rejectVerify: (reason: unknown) => void = () => {};
    mocks.verifyOTC.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectVerify = reject;
        })
    );
    renderLogin();
    const input = await reachCodeStep(user);

    await user.click(screen.getByTestId('login-verify-btn'));
    await waitFor(() => expect(input).toBeDisabled());
    expect(input).not.toHaveFocus();

    await act(async () => {
      rejectVerify({ message: 'Invalid code. 2 attempts remaining.' });
    });

    await expectCodeSelectedAndFocused(input);
  });

  it('refocuses the code again on every wrong attempt', async () => {
    const user = userEvent.setup();
    mocks.verifyOTC
      .mockRejectedValueOnce({ message: 'Invalid code. 2 attempts remaining.', pendingToken: 'ptok-2' })
      .mockRejectedValueOnce({ message: 'Invalid code. 1 attempt remaining.', pendingToken: 'ptok-3' });
    renderLogin();
    const input = await reachCodeStep(user);

    await user.click(screen.getByTestId('login-verify-btn'));
    await expectCodeSelectedAndFocused(input);
    await user.keyboard('87654321');
    await user.click(screen.getByTestId('login-verify-btn'));

    await waitFor(() => expect(mocks.verifyOTC).toHaveBeenCalledTimes(2));
    await expectCodeSelectedAndFocused(input);
  });

  it('keeps the code focused when the sign-in is refused for a suspension', async () => {
    const user = userEvent.setup();
    mocks.verifyOTC.mockRejectedValueOnce({ message: 'Account suspended', suspensionCategory: 'abuse' });
    renderLogin();
    const input = await reachCodeStep(user);

    await user.click(screen.getByTestId('login-verify-btn'));

    expect(await screen.findByTestId('account-suspended-notice')).toBeInTheDocument();
    await expectCodeSelectedAndFocused(input);
  });

  it('does not move focus to the code after a successful verify', async () => {
    const user = userEvent.setup();
    mocks.verifyOTC.mockResolvedValueOnce({
      id: 'u1',
      email: 'person@test.com',
      accessToken: 'atk',
      refreshToken: 'rtk',
    });
    renderLogin();
    const input = await reachCodeStep(user);

    await user.click(screen.getByTestId('login-verify-btn'));

    await waitFor(() => expect(mocks.setCurrentUser).toHaveBeenCalled());
    await waitFor(() => expect(input).toBeEnabled());
    expect(input).not.toHaveFocus();
    expect(mocks.toast.error).not.toHaveBeenCalled();
  });

  it('moves on to the username step without touching the unmounted code input', async () => {
    const user = userEvent.setup();
    mocks.verifyOTC.mockResolvedValueOnce({ registrationRequired: true, email: 'person@test.com', pendingToken: 'p2' });
    renderLogin();
    await reachCodeStep(user);

    await user.click(screen.getByTestId('login-verify-btn'));

    expect(await screen.findByTestId('login-register-username-input')).toBeInTheDocument();
    expect(screen.queryByTestId('login-otc-input')).not.toBeInTheDocument();
  });
});

describe('MultiStepLogin - sign-up line while the public config loads', () => {
  const loadedConfig = { allowTrustedDevices: true };
  // A pending query has no data yet; a settled one has the config (or none, on a failed request).
  const setConfigState = (state: { isPending: boolean; isLoading: boolean }) =>
    Object.assign(mocks.publicConfig, state, { data: state.isPending ? undefined : loadedConfig });
  const expectNoSignUpLine = () => {
    expect(screen.getByTestId('login-register-prompt')).toBeEmptyDOMElement();
    expect(screen.queryByTestId('signup-text')).not.toBeInTheDocument();
    expect(screen.queryByTestId('login-join-waitlist-link')).not.toBeInTheDocument();
    expect(screen.queryByText('Have an invite code?')).not.toBeInTheDocument();
    expect(screen.queryByText('auth.registerNow')).not.toBeInTheDocument();
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.userState.currentUser = null;
    mocks.accessTokenState.accessToken = null;
  });
  afterEach(() => {
    setConfigState({ isPending: false, isLoading: false });
  });

  // One 14px line at Joy body-md's 1.5 line height, so the form does not shift when the text appears.
  const expectLineHeightHeld = () =>
    expect(screen.getByTestId('login-register-prompt')).toHaveStyle({ minHeight: '21px' });

  it.each([false, true])(
    'shows neither sign-up line while the config is fetched (enableRegister=%s)',
    enableRegister => {
      setConfigState({ isPending: true, isLoading: true });
      renderLogin({ enableRegister });
      expectNoSignUpLine();
      expectLineHeightHeld();
    }
  );

  // Under PersistQueryClientProvider the query is pending but not fetching while the IndexedDB cache
  // restores, so isLoading is false then; the line must wait on isPending.
  it('shows neither sign-up line while the persisted cache restores', () => {
    setConfigState({ isPending: true, isLoading: false });
    renderLogin({ enableRegister: false });
    expectNoSignUpLine();
  });

  it('shows "Register now" and no waitlist once an open-registration config loads', () => {
    setConfigState({ isPending: true, isLoading: true });
    const { rerender } = renderLogin({ enableRegister: false });
    expect(screen.queryByTestId('login-join-waitlist-link')).not.toBeInTheDocument();

    setConfigState({ isPending: false, isLoading: false });
    rerender(loginTree({ enableRegister: true }));

    expect(screen.getByTestId('signup-text')).toHaveTextContent('auth.registerNow');
    expect(screen.queryByTestId('login-join-waitlist-link')).not.toBeInTheDocument();
    expectLineHeightHeld();
  });

  it('shows the invite and waitlist line once a closed-registration config loads', () => {
    setConfigState({ isPending: true, isLoading: true });
    const { rerender } = renderLogin({ enableRegister: false });
    expect(screen.queryByTestId('signup-text')).not.toBeInTheDocument();

    setConfigState({ isPending: false, isLoading: false });
    rerender(loginTree({ enableRegister: false }));

    expect(screen.getByTestId('signup-text')).toHaveTextContent('Have an invite code?');
    expect(screen.getByTestId('login-join-waitlist-link')).toHaveTextContent('auth.joinWaitlist');
    expectLineHeightHeld();
  });

  it('falls back to the invite and waitlist line when the config request fails', () => {
    setConfigState({ isPending: false, isLoading: false });
    mocks.publicConfig.data = undefined;
    renderLogin({ enableRegister: false });

    expect(screen.getByTestId('signup-text')).toHaveTextContent('Have an invite code?');
    expect(screen.getByTestId('login-join-waitlist-link')).toHaveTextContent('auth.joinWaitlist');
    expectLineHeightHeld();
  });
});

describe('MultiStepLogin - OAuth sign-in start', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.userState.currentUser = null;
    mocks.accessTokenState.accessToken = null;
    mocks.startOAuthSignIn.mockResolvedValue(undefined);
  });

  it.each([
    ['login-google-btn', '/api/auth/google'],
    ['login-github-btn', '/api/auth/github'],
    ['login-okta-btn', '/api/auth/okta'],
  ])('starts the provider sign-in through the challenge-aware hook from %s', async (testId, startUrl) => {
    const user = userEvent.setup();
    renderLogin();
    await user.click(screen.getByTestId(testId));
    expect(mocks.startOAuthSignIn).toHaveBeenCalledWith(startUrl);
  });

  it('hides the Apple button unless Apple sign-in is enabled', () => {
    renderLogin();
    expect(screen.queryByTestId('login-apple-btn')).toBeNull();
  });

  it('starts the Apple sign-in through the same hook when enabled', async () => {
    const user = userEvent.setup();
    renderLogin({ enableAppleAuth: true });
    await user.click(screen.getByTestId('login-apple-btn'));
    expect(mocks.startOAuthSignIn).toHaveBeenCalledWith('/api/auth/apple');
  });

  it('routes an email-strategy redirect through the same hook', async () => {
    const user = userEvent.setup();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ requiresRedirect: true, redirectUrl: '/api/auth/github' }),
      })
    );
    renderLogin();
    await enterText(user, textboxIn('login-email-input'), 'dev@test.com');
    await user.click(screen.getByTestId('login-continue-btn'));
    await waitFor(() => expect(mocks.startOAuthSignIn).toHaveBeenCalledWith('/api/auth/github'));
    expect(mocks.sendOTC).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('shows the challenge error and stays on the page when the sign-in cannot start', async () => {
    const user = userEvent.setup();
    mocks.startOAuthSignIn.mockRejectedValue(new Error('Could not complete the verification check.'));
    renderLogin();
    await user.click(screen.getByTestId('login-google-btn'));
    await waitFor(() => expect(mocks.toast.error).toHaveBeenCalledWith('Could not complete the verification check.'));
  });

  it('returns to the email step when an email-strategy redirect cannot start', async () => {
    const user = userEvent.setup();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ requiresRedirect: true, redirectUrl: '/api/auth/github' }),
      })
    );
    mocks.startOAuthSignIn.mockRejectedValue(new Error('Could not complete the verification check.'));
    renderLogin();
    await enterText(user, textboxIn('login-email-input'), 'dev@test.com');
    await user.click(screen.getByTestId('login-continue-btn'));
    await waitFor(() => expect(mocks.toast.error).toHaveBeenCalledWith('Could not complete the verification check.'));
    expect(screen.getByTestId('login-continue-btn')).toBeInTheDocument();
    vi.unstubAllGlobals();
  });
});

// The "already logged in" bounce must gate on a LIVE session (currentUser + token), not on a
// stale persisted currentUser alone - otherwise a broken session is trapped in a /login <->
// /accept-policies loop (issue #386). See the isLoggedIn guard in MultiStepLogin.
describe('MultiStepLogin \u2014 already-logged-in redirect guard', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    mocks.userState.currentUser = null;
    mocks.accessTokenState.accessToken = null;
    mocks.routerState.pathname = '/login';
  });

  it('renders the login form and does NOT redirect when currentUser is a stale stub with no access token', () => {
    // The deadlock case: a persisted currentUser survives with no live token. The form must show
    // so the broken session can re-authenticate, and it must not be bounced back into the app shell.
    mocks.userState.currentUser = { id: 'stale-user' };
    mocks.accessTokenState.accessToken = null;

    renderLogin();

    expect(screen.getByTestId('login-email-input')).toBeInTheDocument();
    expect(mocks.applyRedirect).not.toHaveBeenCalled();
  });

  it('redirects away from /login when there is a live session (currentUser + access token)', () => {
    mocks.userState.currentUser = { id: 'real-user' };
    mocks.accessTokenState.accessToken = 'live-token';

    renderLogin();

    // isLoggedIn short-circuits the render to null and the effect bounces to the app shell.
    expect(screen.queryByTestId('login-email-input')).not.toBeInTheDocument();
    expect(mocks.applyRedirect).toHaveBeenCalledWith(expect.anything(), undefined, '/new', true);
  });

  it('redirects from /Login too, since route matching is case-insensitive', () => {
    mocks.routerState.pathname = '/Login';
    mocks.userState.currentUser = { id: 'real-user' };
    mocks.accessTokenState.accessToken = 'live-token';

    renderLogin();

    expect(mocks.applyRedirect).toHaveBeenCalledWith(expect.anything(), undefined, '/new', true);
  });
});

// The login screen is where a signed-out visitor meets the banner, so it is the only place
// they can change a decision before an account exists.
describe('MultiStepLogin - Cookie settings link', () => {
  const TRACKER_ENV = ['NEXT_PUBLIC_GA_MEASUREMENT_ID', 'NEXT_PUBLIC_REDDIT_PIXEL_ID', 'NEXT_PUBLIC_META_PIXEL_ID'];

  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    mocks.userState.currentUser = null;
    mocks.accessTokenState.accessToken = null;
    for (const name of TRACKER_ENV) vi.stubEnv(name, '');
    useCookieSettings.setState({ isOpen: false });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    mocks.websiteUrl = '';
  });

  it('reopens the consent banner from a keyboard-reachable button', () => {
    vi.stubEnv('NEXT_PUBLIC_GA_MEASUREMENT_ID', 'test-id');
    renderLogin();

    const link = screen.getByTestId('login-cookie-settings-link');
    expect(link.tagName).toBe('BUTTON');
    fireEvent.click(link);

    expect(useCookieSettings.getState().isOpen).toBe(true);
  });

  it('opens settings for attribution consent when no tracker is configured', () => {
    renderLogin();

    expect(screen.getByTestId('login-email-input')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('login-cookie-settings-link'));
    expect(useCookieSettings.getState().isOpen).toBe(true);
  });

  it('follows the legal sentence even without a tracker', () => {
    mocks.websiteUrl = 'https://marketing.test';
    renderLogin();

    expect(screen.getByText(/By continuing, you agree to our/)).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('login-cookie-settings-link'));
    expect(useCookieSettings.getState().isOpen).toBe(true);
  });

  it('follows the legal sentence when both are configured', () => {
    mocks.websiteUrl = 'https://marketing.test';
    vi.stubEnv('NEXT_PUBLIC_REDDIT_PIXEL_ID', 'test-id');
    renderLogin();

    expect(screen.getByText(/By continuing, you agree to our/)).toBeInTheDocument();
    expect(screen.getByTestId('login-cookie-settings-link')).toBeInTheDocument();
  });
});

// The email step must tell a returning user that a one-time code is emailed, so they do not go
// looking for a password field or a forgot-password link that this flow does not have.
describe('MultiStepLogin - passwordless email step copy', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    mocks.userState.currentUser = null;
    mocks.accessTokenState.accessToken = null;
  });

  it('tells the user a one-time code is emailed and offers no password or forgot-password affordance', () => {
    renderLogin();

    // The i18n mock echoes the key, so the subtitle's rendered text is its translation key. Pinning
    // the key proves the email step still renders auth.signInOrCreate; the value is checked below.
    expect(screen.getByText('auth.signInOrCreate')).toBeInTheDocument();

    // The copy behind that key names the emailed code and says no password is needed.
    expect(en.auth.signInOrCreate).toMatch(/one-time code/i);
    expect(en.auth.signInOrCreate).toMatch(/no password required/i);
    expect(en.auth.signInOrCreate).not.toMatch(/forgot/i);

    // The email step exposes no password field and no forgot-password link.
    expect(document.querySelector('input[type="password"]')).toBeNull();
    expect(screen.queryByText(/forgot/i)).toBeNull();
    // Accessible-name queries also catch an icon-only control labelled through aria-label.
    expect(screen.queryByRole('link', { name: /forgot/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /forgot/i })).toBeNull();
  });
});

describe('MultiStepLogin - email step guidance and code-request errors', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    mocks.userState.currentUser = null;
    mocks.accessTokenState.accessToken = null;
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ requiresRedirect: false }),
    }) as unknown as typeof fetch;
  });

  it('ties an invalid-email error to the input and announces it', async () => {
    const user = userEvent.setup();
    renderLogin();

    const input = textboxIn('login-email-input');
    await enterText(user, input, 'not-an-email');
    fireEvent.submit(input.closest('form')!);

    const alert = await screen.findByTestId('login-email-error');
    expect(alert).toHaveAttribute('role', 'alert');
    expect(alert).toHaveTextContent('auth.fieldErrors.invalidEmail');
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(input.getAttribute('aria-describedby')).toContain(alert.id);
  });

  it('clears the email error once the user types again', async () => {
    const user = userEvent.setup();
    renderLogin();

    const input = textboxIn('login-email-input');
    await enterText(user, input, 'not-an-email');
    fireEvent.submit(input.closest('form')!);
    await screen.findByTestId('login-email-error');

    await user.type(input, 'x');
    expect(screen.queryByTestId('login-email-error')).not.toBeInTheDocument();
    expect(input).toHaveAttribute('aria-invalid', 'false');
  });

  it('shows an alert and a Continue countdown when the code request is rate limited', async () => {
    const user = userEvent.setup();
    mocks.sendOTC.mockRejectedValueOnce({
      message: 'Rate limit exceeded. Try again in 529 seconds',
      code: 'CLIENT_ERROR_429',
      retryAfterSeconds: 529,
    });
    renderLogin();

    await enterText(user, textboxIn('login-email-input'), 'someone@test.com');
    await user.click(screen.getByTestId('login-continue-btn'));

    const alert = await screen.findByTestId('login-rate-limit-alert');
    expect(alert).toHaveAttribute('role', 'alert');
    expect(alert).toHaveTextContent('auth.rateLimitedMinutes');
    expect(screen.getByTestId('login-continue-btn')).toBeDisabled();
    expect(screen.getByTestId('login-continue-btn')).toHaveTextContent('auth.retryIn');
    expect(mocks.toast.error).not.toHaveBeenCalled();
  });

  it('shows the same notice, not a toast, when resending a code is rate limited', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      mocks.sendOTC.mockResolvedValueOnce({ pendingToken: 'ptok-1' }).mockRejectedValueOnce({
        message: 'Rate limit exceeded',
        code: 'CLIENT_ERROR_429',
        retryAfterSeconds: 120,
      });
      renderLogin();

      await enterText(user, textboxIn('login-email-input'), 'someone@test.com');
      await user.click(screen.getByTestId('login-continue-btn'));
      await screen.findByTestId('login-resend-btn');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(31000);
      });
      await user.click(screen.getByTestId('login-resend-btn'));

      const alert = await screen.findByTestId('login-otc-rate-limit-alert');
      expect(alert).toHaveAttribute('role', 'alert');
      expect(screen.getByTestId('login-resend-btn')).toHaveTextContent('2:00');
      expect(mocks.toast.error).not.toHaveBeenCalled();

      await user.click(screen.getByTestId('login-resend-btn'));
      expect(mocks.sendOTC).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('renders Back to email and Resend code as keyboard-operable buttons on the code step', async () => {
    const user = userEvent.setup();
    mocks.sendOTC.mockResolvedValueOnce({ pendingToken: 'ptok-1' });
    renderLogin();

    await enterText(user, textboxIn('login-email-input'), 'someone@test.com');
    await user.click(screen.getByTestId('login-continue-btn'));

    const back = await screen.findByTestId('login-back-btn');
    const resend = screen.getByTestId('login-resend-btn');
    expect(back.tagName).toBe('BUTTON');
    expect(back).toHaveAttribute('type', 'button');
    expect(resend.tagName).toBe('BUTTON');
    expect(resend).toHaveAttribute('type', 'button');
    expect(resend).toHaveAttribute('aria-disabled', 'true');

    await user.click(resend);
    expect(mocks.sendOTC).toHaveBeenCalledTimes(1);

    back.focus();
    await user.keyboard('{Enter}');
    expect(await screen.findByTestId('login-email-input')).toBeInTheDocument();
  });

  it('ignores a second Resend click while a resend is still in flight', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let finishResend: (value: { pendingToken: string }) => void = () => {};
      mocks.sendOTC
        .mockResolvedValueOnce({ pendingToken: 'ptok-1' })
        .mockReturnValueOnce(new Promise(resolve => (finishResend = resolve)));
      renderLogin();

      await enterText(user, textboxIn('login-email-input'), 'someone@test.com');
      await user.click(screen.getByTestId('login-continue-btn'));
      await screen.findByTestId('login-resend-btn');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(31000);
      });
      await user.dblClick(screen.getByTestId('login-resend-btn'));
      expect(mocks.sendOTC).toHaveBeenCalledTimes(2);

      await act(async () => finishResend({ pendingToken: 'ptok-2' }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(31000);
      });
      await user.click(screen.getByTestId('login-resend-btn'));
      expect(mocks.sendOTC).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('MultiStepLogin - email that cannot open a new account', () => {
  const NOTICE = 'login-email-not-accepted-notice';
  const refused = { pendingToken: 'ptok-1', newAccountsRefused: true };

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    localStorage.clear();
    // Reset, not clear: an unused mockResolvedValueOnce must not leak into the next test.
    mocks.sendOTC.mockReset();
    vi.clearAllMocks();
    mocks.userState.currentUser = null;
    mocks.accessTokenState.accessToken = null;
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ requiresRedirect: false }),
    }) as unknown as typeof fetch;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const requestCode = async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    renderLogin();
    await enterText(user, textboxIn('login-email-input'), 'someone@test.com');
    await user.click(screen.getByTestId('login-continue-btn'));
    await screen.findByTestId('login-otc-input');
    return user;
  };
  const advance = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

  it('shows the notice, subtitle and back link, with no "code sent" toast', async () => {
    mocks.sendOTC.mockResolvedValue(refused);
    await requestCode();

    const notice = screen.getByTestId(NOTICE);
    expect(notice).toHaveAttribute('role', 'status');
    expect(notice).toHaveTextContent('auth.emailNotAcceptedTitle');
    expect(notice).toHaveTextContent('auth.emailNotAccepted');
    expect(screen.getByText('auth.codeSentIfAccount')).toBeInTheDocument();
    expect(screen.queryByText('auth.codeSentTo')).not.toBeInTheDocument();
    expect(screen.getByTestId('login-back-btn')).toHaveTextContent('auth.useDifferentEmail');
    expect(textboxIn('login-otc-input')).toHaveFocus();
    expect(mocks.toast.success).not.toHaveBeenCalled();
  });

  it('leaves the code step unchanged without the flag', async () => {
    mocks.sendOTC.mockResolvedValue({ pendingToken: 'ptok-1' });
    const user = await requestCode();

    expect(screen.queryByTestId(NOTICE)).not.toBeInTheDocument();
    expect(screen.getByText('auth.codeSentTo')).toBeInTheDocument();
    expect(screen.getByTestId('login-back-btn')).toHaveTextContent('auth.backToEmail');
    expect(mocks.toast.success).toHaveBeenCalledTimes(1);
    await advance(31_000);
    expect(screen.getByTestId('otc-no-code-hint')).toBeInTheDocument();

    await user.click(screen.getByTestId('login-back-btn'));
    expect(textboxIn('login-email-input')).toHaveValue('');
  });

  it('keeps Resend working with no toast and no spam-folder hint', async () => {
    mocks.sendOTC.mockResolvedValue(refused);
    const user = await requestCode();

    await advance(31_000);
    expect(screen.queryByTestId('otc-no-code-hint')).not.toBeInTheDocument();
    await user.click(screen.getByTestId('login-resend-btn'));

    await waitFor(() => expect(screen.getByTestId('login-resend-btn')).toHaveAttribute('aria-disabled', 'true'));
    expect(mocks.sendOTC).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId(NOTICE)).toBeInTheDocument();
    expect(mocks.toast.success).not.toHaveBeenCalled();
  });

  it('swaps an earlier "code sent" toast for the notice when a Resend is refused', async () => {
    mocks.sendOTC.mockResolvedValueOnce({ pendingToken: 'ptok-1' }).mockResolvedValueOnce(refused);
    const user = await requestCode();
    expect(mocks.toast.dismiss).not.toHaveBeenCalled();

    await advance(31_000);
    await user.click(screen.getByTestId('login-resend-btn'));

    expect(await screen.findByTestId(NOTICE)).toBeInTheDocument();
    expect(mocks.toast.success).toHaveBeenCalledTimes(1);
    expect(mocks.toast.dismiss).toHaveBeenCalledWith('otc-code-sent');
  });

  it('still verifies a code for someone who has an account', async () => {
    mocks.sendOTC.mockResolvedValue(refused);
    mocks.verifyOTC.mockRejectedValueOnce({ message: 'Invalid code.' });
    const user = await requestCode();

    await enterText(user, textboxIn('login-otc-input'), '12345678');
    await user.click(screen.getByTestId('login-verify-btn'));

    await waitFor(() =>
      expect(mocks.verifyOTC).toHaveBeenCalledWith(
        expect.objectContaining({ email: 'someone@test.com', code: '12345678', pendingToken: 'ptok-1' })
      )
    );
  });

  it('goes back with the email kept and focused, and drops the notice until the next send', async () => {
    mocks.sendOTC.mockResolvedValueOnce(refused).mockResolvedValueOnce({ pendingToken: 'ptok-2' });
    const user = await requestCode();

    await user.click(screen.getByTestId('login-back-btn'));
    const input = textboxIn('login-email-input');
    expect(input).toHaveValue('someone@test.com');
    expect(input).toHaveFocus();
    expect(screen.queryByTestId(NOTICE)).not.toBeInTheDocument();

    await user.clear(input);
    await enterText(user, input, 'someone@work.com');
    await user.click(screen.getByTestId('login-continue-btn'));
    await screen.findByTestId('login-otc-input');
    expect(screen.queryByTestId(NOTICE)).not.toBeInTheDocument();
    expect(mocks.toast.success).toHaveBeenCalledTimes(1);
  });
});

describe('MultiStepLogin - second-factor handoff', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    mocks.userState.currentUser = null;
    mocks.accessTokenState.accessToken = null;
    mocks.mfa.options = null;
    mocks.sendOTC.mockResolvedValue({ pendingToken: 'ptok-1' });
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ requiresRedirect: false }),
    }) as unknown as typeof fetch;
  });

  const submitCode = async (user: ReturnType<typeof userEvent.setup>) => {
    await enterText(user, textboxIn('login-email-input'), 'a@test.com');
    await user.click(screen.getByTestId('login-continue-btn'));
    const otcInput = within(await screen.findByTestId('login-otc-input')).getByRole('textbox');
    await enterText(user, otcInput, '12345678');
    await user.click(screen.getByTestId('login-verify-btn'));
  };

  describe('first landing', () => {
    afterEach(() => window.history.replaceState({}, '', '/'));

    it('lands on the one-time first landing when the URL carries no redirectTo', async () => {
      mocks.verifyOTC.mockResolvedValueOnce({ id: 'u1', accessToken: 'atk', firstLandingPath: '/some/route' });
      renderLogin();

      await submitCode(userEvent.setup());

      await waitFor(() => expect(mocks.applyRedirect).toHaveBeenCalled());
      expect(mocks.applyRedirect).toHaveBeenCalledWith(expect.anything(), '/some/route');
    });

    it('keeps an explicit redirectTo ahead of the first landing', async () => {
      window.history.replaceState({}, '', '/login?redirectTo=%2Fprojects%2Fp1');
      mocks.verifyOTC.mockResolvedValueOnce({ id: 'u1', accessToken: 'atk', firstLandingPath: '/some/route' });
      renderLogin();

      await submitCode(userEvent.setup());

      await waitFor(() => expect(mocks.applyRedirect).toHaveBeenCalled());
      expect(mocks.applyRedirect).toHaveBeenCalledWith(expect.anything(), '/projects/p1');
    });
  });

  it('begins a verify challenge when the code step answers mfaRequired', async () => {
    mocks.verifyOTC.mockResolvedValueOnce({
      mfaRequired: true,
      userId: 'u1',
      accessToken: 'pending-tok',
      passkeyAvailable: true,
    });
    renderLogin();

    await submitCode(userEvent.setup());

    await waitFor(() => expect(mocks.mfa.begin).toHaveBeenCalledTimes(1));
    expect(mocks.mfa.begin).toHaveBeenCalledWith({
      userId: 'u1',
      mfaToken: 'pending-tok',
      mode: 'verify',
      passkeyAvailable: true,
    });
    expect(mocks.setCurrentUser).not.toHaveBeenCalled();
  });

  it('begins a setup challenge when the code step answers mfaSetupRequired', async () => {
    mocks.verifyOTC.mockResolvedValueOnce({ mfaSetupRequired: true, userId: 'u1', accessToken: 'pending-tok' });
    renderLogin();

    await submitCode(userEvent.setup());

    await waitFor(() => expect(mocks.mfa.begin).toHaveBeenCalledTimes(1));
    expect(mocks.mfa.begin).toHaveBeenCalledWith({ userId: 'u1', mfaToken: 'pending-tok', mode: 'setup' });
  });

  it('begins the challenge when the inline registration answers with an MFA login shape', async () => {
    const user = userEvent.setup();
    mocks.verifyOTC
      .mockResolvedValueOnce({ registrationRequired: true, email: 'new@test.com', pendingToken: 'ptok-2' })
      .mockResolvedValueOnce({ mfaRequired: true, userId: 'u2', accessToken: 'pending-2' });
    renderLogin();

    await advanceToUsernameStep(user);
    await enterText(user, textboxIn('login-register-username-input'), 'newbie');
    await acceptInlinePolicies(user);
    await user.click(screen.getByTestId('login-register-username-btn'));

    await waitFor(() => expect(mocks.mfa.begin).toHaveBeenCalledTimes(1));
    expect(mocks.mfa.begin).toHaveBeenCalledWith({
      userId: 'u2',
      mfaToken: 'pending-2',
      mode: 'verify',
      passkeyAvailable: false,
    });
    expect(mocks.setCurrentUser).not.toHaveBeenCalled();
  });

  it('sets the current user from the completed challenge', () => {
    renderLogin();

    mocks.mfa.options!.onComplete({ accessToken: 'full', user: { id: 'u1' } });

    expect(mocks.setCurrentUser).toHaveBeenCalledWith({ id: 'u1' });
  });

  it('navigates to the first landing from the completed challenge', () => {
    renderLogin();

    mocks.mfa.options!.onComplete({ accessToken: 'full', user: { id: 'u1', firstLandingPath: '/some/route' } });

    expect(mocks.applyRedirect).toHaveBeenCalledWith(expect.anything(), '/some/route');
  });

  it('lets an explicit redirectTo win over the first landing after the challenge', () => {
    window.history.replaceState({}, '', '/login?redirectTo=%2Fprojects%2Fp1');
    renderLogin();

    mocks.mfa.options!.onComplete({ accessToken: 'full', user: { id: 'u1', firstLandingPath: '/some/route' } });

    expect(mocks.applyRedirect).toHaveBeenCalledWith(expect.anything(), '/projects/p1');
    window.history.replaceState({}, '', '/');
  });

  it.each([
    ['verify', 'error'],
    ['setup', 'info'],
  ] as const)(
    'restarts from the email step with a %s notice when the challenge is cancelled',
    async (mode, toastKind) => {
      mocks.verifyOTC.mockResolvedValueOnce({ mfaRequired: true, userId: 'u1', accessToken: 'pending-tok' });
      renderLogin();
      await submitCode(userEvent.setup());
      await waitFor(() => expect(mocks.mfa.begin).toHaveBeenCalled());
      expect(screen.queryByTestId('login-email-input')).not.toBeInTheDocument();

      act(() => mocks.mfa.options!.onCancel!(mode));

      expect(await screen.findByTestId('login-email-input')).toBeInTheDocument();
      expect(mocks.toast[toastKind as 'error' | 'info']).toHaveBeenCalledTimes(1);
    }
  );
});

describe('MultiStepLogin - OAuth registration_closed redirect', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.userState.currentUser = null;
    mocks.accessTokenState.accessToken = null;
  });

  afterEach(() => {
    window.history.replaceState({}, '', '/');
  });

  it('explains the invite gate and offers the waitlist, then strips the code from the URL', async () => {
    window.history.replaceState({}, '', '/login?error=registration_closed');
    renderLogin({ enableRegister: false });

    await waitFor(() =>
      expect(mocks.toast.error).toHaveBeenCalledWith(expect.stringMatching(/invite-only/), expect.anything())
    );
    const [, options] = mocks.toast.error.mock.calls[0];
    options.action.onClick();
    expectWaitlistNavigation('oauth_signup_closed', undefined);
    expect(window.location.search).toBe('');
  });

  it('adds no waitlist action to other sign-in errors', async () => {
    window.history.replaceState({}, '', '/login?error=callback_error');
    renderLogin({ enableRegister: false });

    await waitFor(() => expect(mocks.toast.error).toHaveBeenCalled());
    const [, options] = mocks.toast.error.mock.calls[0];
    expect(options.action).toBeUndefined();
  });

  describe('blocked-account notice', () => {
    afterEach(() => {
      mocks.publicConfig = { data: { allowTrustedDevices: true }, isLoading: false, isPending: false };
    });

    it('names the configured support address', async () => {
      mocks.publicConfig = {
        data: { allowTrustedDevices: true, supportEmail: 'help@example.com' },
        isLoading: false,
        isPending: false,
      };
      window.history.replaceState({}, '', '/login?error=account_on_hold');
      renderLogin({ enableRegister: false });

      await waitFor(() =>
        expect(mocks.toast.error).toHaveBeenCalledWith(
          'Your account is on hold pending a payment review. Please contact support. Support: help@example.com',
          expect.anything()
        )
      );
      expect(window.location.search).toBe('');
    });

    it('waits for the public config before showing it', async () => {
      mocks.publicConfig = { data: undefined, isLoading: true, isPending: true };
      window.history.replaceState({}, '', '/login?error=account_on_hold');
      renderLogin({ enableRegister: false });

      expect(mocks.toast.error).not.toHaveBeenCalled();
      expect(window.location.search).toBe('?error=account_on_hold');
    });

    it('shows the notice without an address when none is configured', async () => {
      mocks.publicConfig = {
        data: { allowTrustedDevices: true, supportEmail: '' },
        isLoading: false,
        isPending: false,
      };
      window.history.replaceState({}, '', '/login?error=account_on_hold');
      renderLogin({ enableRegister: false });

      await waitFor(() =>
        expect(mocks.toast.error).toHaveBeenCalledWith(
          'Your account is on hold pending a payment review. Please contact support.',
          expect.anything()
        )
      );
    });
  });
});

describe('MultiStepLogin - signup bot checks', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.formToken.data = 'form-tok-1';
    mocks.sendOTC.mockResolvedValue({ pendingToken: 'ptok-1' });
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ requiresRedirect: false }),
    }) as unknown as typeof fetch;
  });

  const submitEmail = async (user: ReturnType<typeof userEvent.setup>) => {
    await enterText(user, textboxIn('login-email-input'), 'new@test.com');
    await user.click(screen.getByTestId('login-continue-btn'));
    await screen.findByTestId('login-otc-input');
  };

  it('sends the form token and an empty honeypot value with the initial code request', async () => {
    renderLogin();
    await submitEmail(userEvent.setup());
    expect(mocks.sendOTC).toHaveBeenCalledWith({ email: 'new@test.com', formToken: 'form-tok-1', formExtra: '' });
  });

  it('sends the honeypot value when it was filled', async () => {
    const user = userEvent.setup();
    renderLogin();
    await enterText(user, screen.getByTestId('signup-honeypot-input'), 'spam');
    await submitEmail(user);
    expect(mocks.sendOTC).toHaveBeenCalledWith(expect.objectContaining({ formExtra: 'spam' }));
  });

  it('submits immediately without a token when none is loaded', async () => {
    mocks.formToken.data = undefined;
    renderLogin();
    await submitEmail(userEvent.setup());
    expect(mocks.formToken.refetch).not.toHaveBeenCalled();
    expect(mocks.sendOTC).toHaveBeenCalledWith({ email: 'new@test.com', formToken: undefined, formExtra: '' });
  });
});

describe('MultiStepLogin - product hint from redirectTo', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.userState.currentUser = null;
    mocks.accessTokenState.accessToken = null;
  });
  afterEach(() => {
    premiumNav.items = [];
    window.history.replaceState(null, '', '/');
  });

  it('names the product on the email step only', async () => {
    premiumNav.items = [{ path: '/product', label: 'Product' }];
    window.history.replaceState(null, '', '/login?redirectTo=%2Fproduct%2Frun');
    const user = userEvent.setup();
    renderLogin();
    expect(screen.getByTestId('auth-redirect-product-hint')).toHaveTextContent('auth.signInToContinueTo');
    await enterText(user, textboxIn('login-email-input'), 'someone@test.com');
    await user.click(screen.getByTestId('login-continue-btn'));
    await screen.findByTestId('login-otc-input');
    expect(screen.queryByTestId('auth-redirect-product-hint')).toBeNull();
  });

  it('leaves a sign-in with no product redirect unchanged', () => {
    premiumNav.items = [{ path: '/product', label: 'Product' }];
    window.history.replaceState(null, '', '/login?redirectTo=%2Fnew');
    renderLogin();
    expect(screen.queryByTestId('auth-redirect-product-hint')).toBeNull();
    expect(screen.getByText('auth.signInOrCreate')).toBeInTheDocument();
    expect(screen.getByTestId('signup-text')).toHaveTextContent('auth.registerNow');
    expect(screen.getByTestId('login-register-prompt')).toHaveTextContent('auth.noAccount');
    expect(screen.queryByTestId('login-new-here-text')).toBeNull();
  });

  // The email step already says the code signs in or creates an account; a "Register now" link under
  // it reads as a second, required step for a visitor sent here by a product link.
  it('from a product link with registration open, says the email creates the account and offers no register link', () => {
    premiumNav.items = [{ path: '/product', label: 'Product' }];
    window.history.replaceState(null, '', '/login?redirectTo=%2Fproduct%2Frun');
    renderLogin({ enableRegister: true });
    expect(screen.getByText('auth.signInOrCreate')).toBeInTheDocument();
    const prompt = screen.getByTestId('login-register-prompt');
    expect(prompt).toHaveTextContent(/^auth\.newHereEmailCreates$/);
    expect(within(prompt).getByTestId('login-new-here-text')).toBeInTheDocument();
    expect(screen.queryByTestId('signup-text')).toBeNull();
    expect(screen.queryByText(/auth\.noAccount|auth\.registerNow/)).toBeNull();
    expect(screen.queryByRole('button', { name: /register/i })).toBeNull();
    expect(prompt).toHaveStyle({ minHeight: '21px' });
  });

  it('the new-here line matches the one-time-code line it sits under', () => {
    expect(en.auth.newHereEmailCreates).toBe("New here? Enter your email above and we'll create your account.");
    expect(en.auth.newHereEmailCreates).not.toMatch(/register/i);
    expect(en.auth.signInOrCreate).toMatch(/create an account/i);
  });

  it('from a product link with registration closed, keeps the invite and waitlist line', () => {
    premiumNav.items = [{ path: '/product', label: 'Product' }];
    window.history.replaceState(null, '', '/login?redirectTo=%2Fproduct%2Frun');
    renderLogin({ enableRegister: false });
    expect(screen.getByTestId('signup-text')).toHaveTextContent('Have an invite code?');
    expect(screen.getByTestId('login-join-waitlist-link')).toHaveTextContent('auth.joinWaitlist');
    expect(screen.queryByTestId('login-new-here-text')).toBeNull();
  });

  it('from a product link, shows no sign-up line while the public config is pending', () => {
    premiumNav.items = [{ path: '/product', label: 'Product' }];
    window.history.replaceState(null, '', '/login?redirectTo=%2Fproduct%2Frun');
    Object.assign(mocks.publicConfig, { isPending: true, isLoading: true });
    try {
      renderLogin({ enableRegister: true });
      expect(screen.getByTestId('login-register-prompt')).toBeEmptyDOMElement();
    } finally {
      Object.assign(mocks.publicConfig, { isPending: false, isLoading: false });
    }
  });
});
