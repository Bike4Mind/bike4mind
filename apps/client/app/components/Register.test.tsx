import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, within, waitFor, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import { ExternalLinks } from '@client/app/utils/externalLinks';
import { FIRST_SIGNUP_SESSION_KEY } from '@client/app/utils/firstSignupSession';

const mockLogEvent = vi.hoisted(() => vi.fn());
vi.mock('@client/app/hooks/data/analytics', () => ({ useLogEvent: () => ({ mutate: mockLogEvent }) }));

// Data/context deps are stubbed; the real @mui/joy Checkbox + Link and react-hook-form render so we
// can assert the anchors the registration consent checkbox exposes. Open registration is enabled
// (allowOpenRegistration: true, not loading) so the form renders instead of the config gate.
type MfaHookOptions = {
  onComplete: (result: unknown) => void;
  onCancel?: (mode: 'verify' | 'setup') => void;
};

const mocks = vi.hoisted(() => ({
  setCurrentUser: vi.fn(),
  setAccessToken: vi.fn(),
  setVerifiedSession: vi.fn(),
  sendOTC: vi.fn(),
  formToken: { data: 'form-tok-1' as string | undefined, refetch: vi.fn() },
  verifyOTC: vi.fn(),
  startOAuthSignIn: vi.fn(),
  mutateAsync: vi.fn(),
  navigate: vi.fn(),
  routerState: { pathname: '/register' },
  userState: { currentUser: null as unknown },
  allowOpenRegistration: true,
  configLoading: false,
  configError: false,
  configMissingField: false,
  appleSignInEnabled: false,
  trackSignupConversion: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), dismiss: vi.fn() },
  mfa: { options: null as MfaHookOptions | null, begin: vi.fn() },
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
vi.mock('@client/app/hooks/useMfaChallenge', () => ({
  useMfaChallenge: (options: MfaHookOptions) => {
    mocks.mfa.options = options;
    return { begin: mocks.mfa.begin, modalProps: { open: false } };
  },
}));
vi.mock('@client/app/hooks/data/mfa', () => ({
  useVerifyMFA: () => ({ mutateAsync: mocks.mutateAsync, isPending: false }),
  useSetupMFA: () => ({ mutateAsync: mocks.mutateAsync, isPending: false }),
  useVerifyMFASetup: () => ({ mutateAsync: mocks.mutateAsync, isPending: false }),
}));
vi.mock('@client/app/hooks/data/passkeys', () => ({
  useVerifyPasskeyMFA: () => ({ mutateAsync: vi.fn(), isPending: false }),
  describePasskeyMfaError: () => 'Passkey verification failed',
  passkeysSupported: () => false,
}));
vi.mock('@client/app/contexts/UserContext', () => ({
  useUser: () => ({ setCurrentUser: mocks.setCurrentUser, currentUser: mocks.userState.currentUser }),
}));
vi.mock('@client/app/hooks/useAccessToken', () => ({
  useAccessToken: Object.assign(() => ({ setAccessToken: mocks.setAccessToken }), {
    getState: () => ({ setVerifiedSession: mocks.setVerifiedSession }),
  }),
}));
vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => mocks.navigate,
  useRouter: () => ({ history: { location: { pathname: mocks.routerState.pathname } } }),
}));
vi.mock('@client/app/utils/authRedirect', async importOriginal => ({
  ...(await importOriginal<typeof import('@client/app/utils/authRedirect')>()),
  applyRedirect: vi.fn(),
  appendRedirectTo: (url: string) => url,
}));
const premiumNav = vi.hoisted(() => ({ items: [] as import('@client/app/premiumContract').PremiumNavDescriptor[] }));
vi.mock('@client/app/premium-generated/premiumNavItems.generated', () => ({
  get premiumNavItems() {
    return premiumNav.items;
  },
}));
vi.mock('@client/app/utils/sessionBootstrap', () => ({ resetSessionBootstrap: vi.fn() }));
vi.mock('@client/app/utils/refreshCoordinator', () => ({ resetRefreshCoordinator: vi.fn() }));
vi.mock('@client/app/utils/signupConversion', () => ({ trackSignupConversion: mocks.trackSignupConversion }));
vi.mock('@client/app/hooks/useCommonStyles', () => ({
  useCommonStyles: () => ({ inputStyles: {}, dividerStyles: {} }),
}));
vi.mock('@client/app/hooks/useGetLogo', () => ({ default: () => '/logo.png' }));
vi.mock('@client/app/hooks/data/settings', () => ({
  useBrandingSettings: () => ({}),
  usePublicConfig: () => {
    if (mocks.configError) return { data: undefined, isLoading: false, isError: true };
    if (mocks.configMissingField) return { data: { appleSignInEnabled: false }, isLoading: false, isError: false };
    return {
      data: mocks.configLoading
        ? undefined
        : { allowOpenRegistration: mocks.allowOpenRegistration, appleSignInEnabled: mocks.appleSignInEnabled },
      isLoading: mocks.configLoading,
    };
  },
}));
vi.mock('./common/MFAModal', () => ({ default: () => null }));
vi.mock('next/image', () => ({ default: () => null }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => inviteCodeCopy(k) }),
  Trans: ({ i18nKey }: { i18nKey?: string }) => i18nKey ?? null,
}));
vi.mock('sonner', () => ({ toast: mocks.toast }));

import { applyRedirect } from '@client/app/utils/authRedirect';
import Register from './Register';
import en from '@client/app/locales/en.json';

// Invite-code keys resolve through the shipped en.json (so the exact strings asserted below are the
// real ones); every other key stays an identity, as before.
function inviteCodeCopy(key: string): string {
  return /^auth\.(inviteCode|noInviteCode|joinWaitlist)/.test(key)
    ? ((en.auth as Record<string, unknown>)[key.slice('auth.'.length)] as string)
    : key;
}

const appTheme = extendTheme({ ...getThemeConfig() });
const renderRegister = () =>
  render(
    <CssVarsProvider theme={appTheme}>
      <Register />
    </CssVarsProvider>
  );

// Per-keystroke input is not under test here; pasting fills a field in one change event.
const fill = async (user: ReturnType<typeof userEvent.setup>, field: HTMLElement, text: string) => {
  await user.click(field);
  await user.paste(text);
};

describe('Register', () => {
  beforeEach(() => {
    mocks.allowOpenRegistration = true;
    mocks.configLoading = false;
    mocks.configError = false;
    mocks.configMissingField = false;
    mocks.appleSignInEnabled = false;
  });

  describe('invite code field wording', () => {
    it('labels the field optional with a hint on open registration, and Continue works with it empty', async () => {
      renderRegister();
      expect(screen.getByLabelText('Invite code (optional)')).toBeInTheDocument();
      expect(screen.getByTestId('register-invite-optional-hint')).toHaveTextContent(
        'Have a code from a friend? Add it here.'
      );
      expect(screen.getByLabelText('Invite code (optional)')).not.toBeRequired();
      expect(screen.getByLabelText('Invite code (optional)')).toHaveAccessibleDescription(
        'Have a code from a friend? Add it here.'
      );
      expect(screen.queryByTestId('register-join-waitlist-link')).not.toBeInTheDocument();
      const user = userEvent.setup();
      await fill(user, within(screen.getByTestId('register-username-input')).getByRole('textbox'), 'newbie');
      await fill(user, within(screen.getByTestId('register-email-input')).getByRole('textbox'), 'new@test.com');
      await user.click(within(screen.getByTestId('register-aup-tos-checkbox')).getByRole('checkbox'));
      await user.click(within(screen.getByTestId('register-age-checkbox')).getByRole('checkbox'));
      expect(screen.getByTestId('register-submit-btn')).toBeEnabled();
    });

    it('labels the field plainly, required, with the waitlist line when registration is closed', () => {
      mocks.allowOpenRegistration = false;
      renderRegister();
      expect(screen.getByLabelText(/^Invite code/)).toBeRequired();
      expect(screen.getByText('Invite code', { selector: 'label' })).toBeInTheDocument();
      expect(screen.queryByText('Invite code (optional)')).not.toBeInTheDocument();
      expect(screen.queryByTestId('register-invite-optional-hint')).not.toBeInTheDocument();
      expect(screen.getByText('No invite code?', { exact: false })).toBeInTheDocument();
      expect(screen.getByTestId('register-join-waitlist-link')).toHaveTextContent('Join the waitlist');
    });

    it('shows neither wording while the public config is loading', () => {
      mocks.configLoading = true;
      renderRegister();
      expect(screen.getByTestId('register-config-gate')).toBeInTheDocument();
      expect(screen.queryByText('Invite code', { exact: false })).not.toBeInTheDocument();
      expect(screen.queryByTestId('register-invite-optional-hint')).not.toBeInTheDocument();
    });
  });

  it.each([
    ['register-google-btn', '/api/auth/google'],
    ['register-github-btn', '/api/auth/github'],
    ['register-okta-btn', '/api/auth/okta'],
  ])('starts the provider sign-up through the challenge-aware hook from %s', async (testId, startUrl) => {
    mocks.startOAuthSignIn.mockResolvedValue(undefined);
    const user = userEvent.setup();
    renderRegister();
    await user.click(screen.getByTestId(testId));
    expect(mocks.startOAuthSignIn).toHaveBeenCalledWith(startUrl);
  });

  it('carries a typed invite code into the provider start URL', async () => {
    mocks.startOAuthSignIn.mockResolvedValue(undefined);
    const user = userEvent.setup();
    renderRegister();
    await fill(user, within(screen.getByTestId('register-invite-input')).getByRole('textbox'), ' REF 1&x ');
    await user.click(screen.getByTestId('register-google-btn'));
    expect(mocks.startOAuthSignIn).toHaveBeenCalledWith('/api/auth/google?inviteCode=REF%201%26x');
  });

  it('prefills the invite code from ?code= and strips it from the address bar', async () => {
    mocks.startOAuthSignIn.mockResolvedValue(undefined);
    window.history.replaceState(null, '', '/register?code=WELCOME-1&redirectTo=%2Fquest');
    try {
      const user = userEvent.setup();
      renderRegister();
      expect(within(screen.getByTestId('register-invite-input')).getByRole('textbox')).toHaveValue('WELCOME-1');
      expect(window.location.search).toBe('?redirectTo=%2Fquest');
      await user.click(screen.getByTestId('register-google-btn'));
      expect(mocks.startOAuthSignIn).toHaveBeenCalledWith('/api/auth/google?inviteCode=WELCOME-1');
    } finally {
      window.history.replaceState(null, '', '/');
    }
  });

  it('hides the Apple sign-up button unless the deployment enables it', () => {
    renderRegister();
    expect(screen.queryByTestId('register-apple-btn')).toBeNull();
  });

  it('starts the Apple sign-up when the deployment enables it', async () => {
    mocks.appleSignInEnabled = true;
    mocks.startOAuthSignIn.mockResolvedValue(undefined);
    const user = userEvent.setup();
    renderRegister();
    await user.click(screen.getByTestId('register-apple-btn'));
    expect(mocks.startOAuthSignIn).toHaveBeenCalledWith('/api/auth/apple');
  });

  it('shows the challenge error and stays on the page when the sign-up cannot start', async () => {
    mocks.startOAuthSignIn.mockRejectedValue(new Error('Could not complete the verification check.'));
    const user = userEvent.setup();
    renderRegister();
    await user.click(screen.getByTestId('register-google-btn'));
    await waitFor(() => expect(mocks.toast.error).toHaveBeenCalledWith('Could not complete the verification check.'));
  });

  // Regression guard for #59: the ToS/AUP/Privacy links in the acceptance-checkbox label must
  // point at the right policy pages and open in a new tab. (The underlying bug - clicks landing
  // on the checkbox's transparent input overlay instead of the anchor - is a visual stacking-order
  // issue jsdom cannot reproduce, so it is verified in a browser, not here. See the fix: each Link
  // is raised above the overlay via the shared CHECKBOX_LABEL_LINK_SX.)
  it('renders the policy links with the correct href, new-tab target, and rel', () => {
    renderRegister();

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
});

describe('Register - already-logged-in bounce', () => {
  beforeEach(() => {
    vi.mocked(applyRedirect).mockClear();
    mocks.userState.currentUser = { id: 'real-user' };
    mocks.routerState.pathname = '/register';
  });

  afterEach(() => {
    mocks.userState.currentUser = null;
    mocks.routerState.pathname = '/register';
  });

  it.each(['/register', '/Register'])('redirects away from %s when a session exists', pathname => {
    mocks.routerState.pathname = pathname;
    renderRegister();

    expect(applyRedirect).toHaveBeenCalledTimes(1);
    expect(applyRedirect).toHaveBeenCalledWith(expect.anything(), undefined, '/', true);
  });
});

describe('Register - field errors and rate limiting', () => {
  it('ties the inline email error to the input with aria-describedby and role=alert', async () => {
    const user = userEvent.setup();
    renderRegister();

    const input = within(screen.getByTestId('register-email-input')).getByRole('textbox');
    await fill(user, input, 'not-an-email');
    await user.tab();

    const alert = screen.getByTestId('register-email-error');
    expect(alert).toHaveAttribute('role', 'alert');
    expect(alert).toHaveTextContent('auth.fieldErrors.invalidEmail');
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(input).toHaveAttribute('aria-describedby', alert.id);
  });

  it('ties the inline username error to the input with aria-describedby and role=alert', async () => {
    const user = userEvent.setup();
    renderRegister();

    const input = within(screen.getByTestId('register-username-input')).getByRole('textbox');
    await fill(user, input, 'bad name!');
    await user.tab();

    const alert = screen.getByTestId('register-username-error');
    expect(alert).toHaveAttribute('role', 'alert');
    expect(alert).toHaveTextContent('auth.fieldErrors.invalidUsername');
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(input).toHaveAttribute('aria-describedby', alert.id);
  });

  it('shows an alert and disables Continue with a countdown when the code request is rate limited', async () => {
    const user = userEvent.setup();
    mocks.sendOTC.mockRejectedValueOnce({
      message: 'Rate limit exceeded. Try again in 573 seconds',
      code: 'CLIENT_ERROR_429',
      retryAfterSeconds: 573,
    });
    renderRegister();

    await fill(user, within(screen.getByTestId('register-username-input')).getByRole('textbox'), 'newbie');
    await fill(user, within(screen.getByTestId('register-email-input')).getByRole('textbox'), 'new@test.com');
    await user.click(within(screen.getByTestId('register-aup-tos-checkbox')).getByRole('checkbox'));
    await user.click(within(screen.getByTestId('register-age-checkbox')).getByRole('checkbox'));
    await user.click(screen.getByTestId('register-submit-btn'));

    const alert = await screen.findByTestId('register-rate-limit-alert');
    expect(alert).toHaveAttribute('role', 'alert');
    expect(screen.getByTestId('register-submit-btn')).toBeDisabled();
    expect(screen.getByTestId('register-submit-btn')).toHaveTextContent('auth.retryIn');
  });

  it('shows a failed code send inline in the form, above the Login link, and clears it on dismiss', async () => {
    const user = userEvent.setup();
    mocks.sendOTC.mockRejectedValueOnce({ code: 'CLIENT_ERROR_500', message: 'Server down' });
    renderRegister();

    await fill(user, within(screen.getByTestId('register-username-input')).getByRole('textbox'), 'newbie');
    await fill(user, within(screen.getByTestId('register-email-input')).getByRole('textbox'), 'new@test.com');
    await user.click(within(screen.getByTestId('register-aup-tos-checkbox')).getByRole('checkbox'));
    await user.click(within(screen.getByTestId('register-age-checkbox')).getByRole('checkbox'));
    await user.click(screen.getByTestId('register-submit-btn'));

    const alert = (await screen.findByText('Server down')).closest('[role="alert"]') as HTMLElement;
    expect(screen.getByTestId('register-form')).toContainElement(alert);
    expect(
      alert.compareDocumentPosition(screen.getByTestId('register-login-btn')) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    expect(getComputedStyle(alert).position).not.toBe('fixed');

    await user.click(screen.getByRole('button', { name: 'Dismiss error' }));
    expect(screen.queryByText('Server down')).not.toBeInTheDocument();
  });
});

describe('Register - email that cannot open a new account', () => {
  const refused = { pendingToken: 'ptok-1', newAccountsRefused: true };
  const emailInput = () => within(screen.getByTestId('register-email-input')).getByRole('textbox');

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mocks.sendOTC.mockReset();
    vi.clearAllMocks();
    mocks.allowOpenRegistration = true;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const submitForm = async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    renderRegister();
    await fill(user, within(screen.getByTestId('register-username-input')).getByRole('textbox'), 'newbie');
    await fill(user, emailInput(), 'new@test.com');
    await user.click(within(screen.getByTestId('register-aup-tos-checkbox')).getByRole('checkbox'));
    await user.click(within(screen.getByTestId('register-age-checkbox')).getByRole('checkbox'));
    await user.click(screen.getByTestId('register-submit-btn'));
    return user;
  };
  const expectInlineError = async () => {
    await waitFor(() => expect(screen.getByTestId('register-email-error')).toHaveTextContent('auth.emailNotAccepted'));
    expect(emailInput()).toHaveAttribute('aria-invalid', 'true');
    expect(screen.queryByTestId('register-otc-input')).not.toBeInTheDocument();
  };

  it('stays on the form with an inline error and no toast, and typing clears it', async () => {
    mocks.sendOTC.mockResolvedValue(refused);
    const user = await submitForm();

    await expectInlineError();
    expect(screen.getByTestId('register-email-error')).toHaveAttribute('role', 'alert');
    expect(mocks.toast.dismiss).toHaveBeenCalledWith('otc-code-sent');
    expect(mocks.toast.success).not.toHaveBeenCalled();
    expect(mocks.toast.error).not.toHaveBeenCalled();

    await user.type(emailInput(), 'x');
    expect(screen.getByTestId('register-email-error')).toBeEmptyDOMElement();
    expect(emailInput()).toHaveAttribute('aria-invalid', 'false');
  });

  it('accepts a different email straight after', async () => {
    mocks.sendOTC.mockResolvedValueOnce(refused).mockResolvedValueOnce({ pendingToken: 'ptok-2' });
    const user = await submitForm();
    await expectInlineError();

    await user.clear(emailInput());
    await fill(user, emailInput(), 'new@work.com');
    await user.click(screen.getByTestId('register-submit-btn'));

    expect(await screen.findByTestId('register-otc-input')).toBeInTheDocument();
    expect(mocks.sendOTC).toHaveBeenLastCalledWith(expect.objectContaining({ email: 'new@work.com' }));
  });

  it('returns to the form with the error, focused on the email, when a Resend is refused', async () => {
    mocks.sendOTC.mockResolvedValueOnce({ pendingToken: 'ptok-1' }).mockResolvedValueOnce(refused);
    const user = await submitForm();
    await screen.findByTestId('register-otc-input');
    mocks.toast.success.mockClear();
    await act(async () => void (await vi.advanceTimersByTimeAsync(31_000)));

    await user.click(screen.getByTestId('register-resend-btn'));

    await expectInlineError();
    expect(emailInput()).toHaveFocus();
    expect(emailInput()).toHaveValue('new@test.com');
    expect(mocks.toast.success).not.toHaveBeenCalled();
    expect(mocks.toast.dismiss).toHaveBeenCalledWith('otc-code-sent');
  });
});

describe('Register - second-factor handoff', () => {
  const submitCode = async (user: ReturnType<typeof userEvent.setup>) => {
    mocks.sendOTC.mockResolvedValue({ pendingToken: 'ptok-1' });
    await fill(user, within(screen.getByTestId('register-username-input')).getByRole('textbox'), 'newbie');
    await fill(user, within(screen.getByTestId('register-email-input')).getByRole('textbox'), 'new@test.com');
    await user.click(within(screen.getByTestId('register-aup-tos-checkbox')).getByRole('checkbox'));
    await user.click(within(screen.getByTestId('register-age-checkbox')).getByRole('checkbox'));
    await user.click(screen.getByTestId('register-submit-btn'));
    const otcInput = within(await screen.findByTestId('register-otc-input')).getByRole('textbox');
    await fill(user, otcInput, '12345678');
    await user.click(screen.getByTestId('register-verify-btn'));
  };

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    mocks.mfa.options = null;
    mocks.allowOpenRegistration = true;
  });

  it('allows invite-only email signup and preserves the invite across code retries', async () => {
    mocks.allowOpenRegistration = false;
    mocks.verifyOTC
      .mockRejectedValueOnce({ message: 'Try again', pendingToken: 'ptok-retry' })
      .mockResolvedValueOnce({ user: { id: 'invited-user' }, accessToken: 'full' });
    const user = userEvent.setup();
    renderRegister();

    expect(screen.getByTestId('register-form')).toBeInTheDocument();
    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(screen.getByText('Google')).not.toBeVisible();
    await fill(user, within(screen.getByTestId('register-invite-input')).getByRole('textbox'), ' INVITE123 ');
    await submitCode(user);
    await waitFor(() => expect(mocks.verifyOTC).toHaveBeenCalledTimes(1));
    expect(mocks.verifyOTC).toHaveBeenLastCalledWith(expect.objectContaining({ inviteCode: 'INVITE123' }));
    await user.click(screen.getByTestId('register-verify-btn'));
    await waitFor(() => expect(mocks.setCurrentUser).toHaveBeenCalledWith({ id: 'invited-user' }));
    expect(mocks.verifyOTC).toHaveBeenLastCalledWith(
      expect.objectContaining({ inviteCode: 'INVITE123', pendingToken: 'ptok-retry' })
    );
  });

  it('renders Resend code and Back as keyboard-operable buttons on the code step', async () => {
    const user = userEvent.setup();
    mocks.sendOTC.mockResolvedValue({ pendingToken: 'ptok-1' });
    renderRegister();
    await fill(user, within(screen.getByTestId('register-username-input')).getByRole('textbox'), 'newbie');
    await fill(user, within(screen.getByTestId('register-email-input')).getByRole('textbox'), 'new@test.com');
    await user.click(within(screen.getByTestId('register-aup-tos-checkbox')).getByRole('checkbox'));
    await user.click(within(screen.getByTestId('register-age-checkbox')).getByRole('checkbox'));
    await user.click(screen.getByTestId('register-submit-btn'));

    const resend = await screen.findByTestId('register-resend-btn');
    const back = screen.getByTestId('register-back-btn');
    expect(resend.tagName).toBe('BUTTON');
    expect(resend).toHaveAttribute('type', 'button');
    expect(resend).toHaveAttribute('aria-disabled', 'true');
    await user.click(resend);
    expect(mocks.sendOTC).toHaveBeenCalledTimes(1);
    expect(back.tagName).toBe('BUTTON');
    expect(back).toHaveAttribute('type', 'button');

    back.focus();
    await user.keyboard('{Enter}');
    expect(await screen.findByTestId('register-form')).toBeInTheDocument();
  });

  it('puts focus on the username field when Back returns to the form, keeping what was typed', async () => {
    const user = userEvent.setup();
    mocks.sendOTC.mockResolvedValue({ pendingToken: 'ptok-1' });
    renderRegister();
    expect(document.body).toHaveFocus();

    await fill(user, within(screen.getByTestId('register-username-input')).getByRole('textbox'), 'newbie');
    await fill(user, within(screen.getByTestId('register-email-input')).getByRole('textbox'), 'new@test.com');
    await user.click(within(screen.getByTestId('register-aup-tos-checkbox')).getByRole('checkbox'));
    await user.click(within(screen.getByTestId('register-age-checkbox')).getByRole('checkbox'));
    await user.click(screen.getByTestId('register-submit-btn'));
    await user.click(await screen.findByTestId('register-back-btn'));

    await screen.findByTestId('register-form');
    const usernameInput = within(screen.getByTestId('register-username-input')).getByRole('textbox');
    expect(usernameInput).toHaveFocus();
    expect(usernameInput).toHaveValue('newbie');
    expect(within(screen.getByTestId('register-email-input')).getByRole('textbox')).toHaveValue('new@test.com');
  });

  it('returns to the form with the refused invite shown on the invite field, and editing clears it', async () => {
    mocks.verifyOTC.mockRejectedValueOnce({
      message: 'Invalid invite code',
      field: 'inviteCode',
      pendingToken: 'ptok-retry',
    });
    const user = userEvent.setup();
    renderRegister();

    await fill(user, within(screen.getByTestId('register-invite-input')).getByRole('textbox'), 'BADCODE');
    await submitCode(user);

    const inlineError = await screen.findByTestId('register-invite-error');
    expect(inlineError).toHaveTextContent('Invalid invite code');
    expect(screen.queryByTestId('register-otc-input')).not.toBeInTheDocument();
    const inviteInput = within(screen.getByTestId('register-invite-input')).getByRole('textbox');
    expect(inviteInput).toHaveValue('BADCODE');
    expect(inviteInput).toHaveAttribute('aria-invalid', 'true');
    expect(inviteInput).toHaveAccessibleDescription('Invalid invite code');
    expect(screen.queryByTestId('register-invite-optional-hint')).not.toBeInTheDocument();
    expect(mocks.toast.error).not.toHaveBeenCalled();

    await user.type(inviteInput, 'X');
    expect(screen.queryByTestId('register-invite-error')).not.toBeInTheDocument();
    expect(inviteInput).toHaveAttribute('aria-invalid', 'false');
    expect(screen.getByTestId('register-invite-optional-hint')).toBeInTheDocument();
  });

  it('puts focus on the invite field when a refused invite code returns to the form', async () => {
    mocks.verifyOTC.mockRejectedValueOnce({
      message: 'Invalid invite code',
      field: 'inviteCode',
      pendingToken: 'ptok-retry',
    });
    const user = userEvent.setup();
    renderRegister();

    await fill(user, within(screen.getByTestId('register-invite-input')).getByRole('textbox'), 'BADCODE');
    await submitCode(user);

    await screen.findByTestId('register-invite-error');
    const inviteInput = within(screen.getByTestId('register-invite-input')).getByRole('textbox');
    expect(inviteInput).toHaveFocus();
    expect(inviteInput).toHaveAttribute('aria-invalid', 'true');
  });

  it('keeps other verify failures on the code step as a toast', async () => {
    mocks.verifyOTC.mockRejectedValueOnce({ message: 'Invalid code.', pendingToken: 'ptok-retry' });
    const user = userEvent.setup();
    renderRegister();

    await submitCode(user);

    await waitFor(() => expect(mocks.toast.error).toHaveBeenCalledWith('Invalid code.'));
    expect(screen.getByTestId('register-otc-input')).toBeInTheDocument();
    expect(screen.queryByTestId('register-invite-error')).not.toBeInTheDocument();
  });

  describe('code input focus after a failed verify', () => {
    // A failing assertion must not leave queued rejections for the tests that follow.
    afterEach(() => {
      mocks.verifyOTC.mockReset();
    });

    const CODE = '12345678';

    const codeInput = () => within(screen.getByTestId('register-otc-input')).getByRole('textbox') as HTMLInputElement;

    const expectCodeSelectedAndFocused = async (input: HTMLInputElement) => {
      await waitFor(() => expect(input).toHaveFocus());
      expect(input).toBeEnabled();
      expect(input.selectionStart).toBe(0);
      expect(input.selectionEnd).toBe(CODE.length);
    };

    it('puts focus back on the code and selects it after a wrong code submitted with the button', async () => {
      mocks.verifyOTC.mockRejectedValueOnce({ message: 'Invalid code. 2 attempts remaining.', pendingToken: 'p2' });
      const user = userEvent.setup();
      renderRegister();

      await submitCode(user);

      await waitFor(() => expect(mocks.toast.error).toHaveBeenCalledWith('Invalid code. 2 attempts remaining.'));
      await expectCodeSelectedAndFocused(codeInput());
    });

    it('puts focus back on the code and selects it after a wrong code submitted with Enter', async () => {
      mocks.verifyOTC.mockRejectedValueOnce({ message: 'Invalid code. 1 attempt remaining.', pendingToken: 'p2' });
      const user = userEvent.setup();
      renderRegister();
      mocks.sendOTC.mockResolvedValue({ pendingToken: 'ptok-1' });
      await fill(user, within(screen.getByTestId('register-username-input')).getByRole('textbox'), 'newbie');
      await fill(user, within(screen.getByTestId('register-email-input')).getByRole('textbox'), 'new@test.com');
      await user.click(within(screen.getByTestId('register-aup-tos-checkbox')).getByRole('checkbox'));
      await user.click(within(screen.getByTestId('register-age-checkbox')).getByRole('checkbox'));
      await user.click(screen.getByTestId('register-submit-btn'));
      const input = within(await screen.findByTestId('register-otc-input')).getByRole('textbox') as HTMLInputElement;
      await fill(user, input, CODE);

      await user.keyboard('{Enter}');

      await waitFor(() => expect(mocks.toast.error).toHaveBeenCalledWith('Invalid code. 1 attempt remaining.'));
      await expectCodeSelectedAndFocused(input);
    });

    it('waits for the code input to be enabled again before refocusing it', async () => {
      let rejectVerify: (reason: unknown) => void = () => {};
      mocks.verifyOTC.mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectVerify = reject;
          })
      );
      const user = userEvent.setup();
      renderRegister();

      await submitCode(user);
      const input = codeInput();
      await waitFor(() => expect(input).toBeDisabled());
      expect(input).not.toHaveFocus();

      await act(async () => {
        rejectVerify({ message: 'Invalid code. 2 attempts remaining.' });
      });

      await expectCodeSelectedAndFocused(input);
    });

    it('refocuses the code again on every wrong attempt', async () => {
      mocks.verifyOTC
        .mockRejectedValueOnce({ message: 'Invalid code. 2 attempts remaining.', pendingToken: 'p2' })
        .mockRejectedValueOnce({ message: 'Invalid code. 1 attempt remaining.', pendingToken: 'p3' });
      const user = userEvent.setup();
      renderRegister();

      await submitCode(user);
      const input = codeInput();
      await expectCodeSelectedAndFocused(input);
      await user.keyboard('87654321');
      await user.click(screen.getByTestId('register-verify-btn'));

      await waitFor(() => expect(mocks.verifyOTC).toHaveBeenCalledTimes(2));
      await expectCodeSelectedAndFocused(input);
    });

    it('does not move focus to the code after a successful verify', async () => {
      mocks.verifyOTC.mockResolvedValueOnce({ user: { id: 'new-user' }, accessToken: 'full' });
      const user = userEvent.setup();
      renderRegister();

      await submitCode(user);

      await waitFor(() => expect(mocks.setCurrentUser).toHaveBeenCalled());
      const input = codeInput();
      await waitFor(() => expect(input).toBeEnabled());
      expect(input).not.toHaveFocus();
    });

    it('does not refocus a code input that is gone when a refused invite sends the user back to the form', async () => {
      mocks.verifyOTC.mockRejectedValueOnce({
        message: 'Invalid invite code',
        field: 'inviteCode',
        pendingToken: 'p2',
      });
      const user = userEvent.setup();
      renderRegister();

      await fill(user, within(screen.getByTestId('register-invite-input')).getByRole('textbox'), 'BADCODE');
      await submitCode(user);

      expect(await screen.findByTestId('register-invite-error')).toBeInTheDocument();
      expect(screen.queryByTestId('register-otc-input')).not.toBeInTheDocument();
    });
  });

  it('ignores a second Resend click while a resend is still in flight', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let finishResend: (value: { pendingToken: string }) => void = () => {};
      mocks.sendOTC
        .mockResolvedValueOnce({ pendingToken: 'ptok-1' })
        .mockReturnValueOnce(new Promise(resolve => (finishResend = resolve)));
      renderRegister();
      await fill(user, within(screen.getByTestId('register-username-input')).getByRole('textbox'), 'newbie');
      await fill(user, within(screen.getByTestId('register-email-input')).getByRole('textbox'), 'new@test.com');
      await user.click(within(screen.getByTestId('register-aup-tos-checkbox')).getByRole('checkbox'));
      await user.click(within(screen.getByTestId('register-age-checkbox')).getByRole('checkbox'));
      await user.click(screen.getByTestId('register-submit-btn'));
      await screen.findByTestId('register-resend-btn');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(31000);
      });
      await user.dblClick(screen.getByTestId('register-resend-btn'));
      expect(mocks.sendOTC).toHaveBeenCalledTimes(2);
      await act(async () => finishResend({ pendingToken: 'ptok-2' }));
    } finally {
      vi.useRealTimers();
    }
  });

  it('requires an invite before sending a code on an invite-only instance', async () => {
    mocks.allowOpenRegistration = false;
    renderRegister();
    const user = userEvent.setup();
    await fill(user, within(screen.getByTestId('register-username-input')).getByRole('textbox'), 'newbie');
    await fill(user, within(screen.getByTestId('register-email-input')).getByRole('textbox'), 'new@test.com');
    await user.click(within(screen.getByTestId('register-aup-tos-checkbox')).getByRole('checkbox'));
    await user.click(within(screen.getByTestId('register-age-checkbox')).getByRole('checkbox'));
    expect(screen.getByTestId('register-submit-btn')).toBeDisabled();
    expect(mocks.sendOTC).not.toHaveBeenCalled();
  });

  it('sends an invite-less visitor to the waitlist with the email they typed', async () => {
    mocks.allowOpenRegistration = false;
    renderRegister();
    const user = userEvent.setup();
    await fill(user, within(screen.getByTestId('register-email-input')).getByRole('textbox'), 'new@test.com');
    await user.click(screen.getByTestId('register-join-waitlist-link'));

    expect(mocks.navigate).toHaveBeenCalledWith(
      expect.objectContaining({ to: '/subscribe', search: { source: 'register_signup_closed' } })
    );
    const { state } = mocks.navigate.mock.calls.at(-1)[0];
    expect(state({})).toEqual({ waitlistEmail: 'new@test.com' });
  });

  it('marks a freshly registered account first session before entering the app', async () => {
    mocks.verifyOTC.mockResolvedValueOnce({ user: { id: 'new-user' }, accessToken: 'full' });
    renderRegister();
    await submitCode(userEvent.setup());
    await waitFor(() => expect(mocks.setCurrentUser).toHaveBeenCalledWith({ id: 'new-user' }));
    expect(JSON.parse(localStorage.getItem(FIRST_SIGNUP_SESSION_KEY) as string).userId).toBe('new-user');
    expect(mocks.setVerifiedSession).toHaveBeenCalledWith('full');
  });

  it('does not mark an existing account login as a first session', async () => {
    mocks.verifyOTC.mockResolvedValueOnce({ id: 'existing-user', accessToken: 'full' });
    renderRegister();
    await submitCode(userEvent.setup());
    await waitFor(() => expect(mocks.setCurrentUser).toHaveBeenCalled());
    expect(localStorage.getItem(FIRST_SIGNUP_SESSION_KEY)).toBeNull();
  });

  it('begins a verify challenge when the account already exists and demands MFA', async () => {
    mocks.verifyOTC.mockResolvedValueOnce({
      mfaRequired: true,
      userId: 'u1',
      accessToken: 'pending-tok',
      passkeyAvailable: true,
    });
    renderRegister();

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

  it('begins a setup challenge when the response is mfaSetupRequired', async () => {
    mocks.verifyOTC.mockResolvedValueOnce({ mfaSetupRequired: true, userId: 'u1', accessToken: 'pending-tok' });
    renderRegister();

    await submitCode(userEvent.setup());

    await waitFor(() => expect(mocks.mfa.begin).toHaveBeenCalledTimes(1));
    expect(mocks.mfa.begin).toHaveBeenCalledWith({ userId: 'u1', mfaToken: 'pending-tok', mode: 'setup' });
  });

  it('logs policies_accepted once a new account is created', async () => {
    mocks.verifyOTC.mockResolvedValueOnce({ user: { id: 'new-1', email: 'new@test.com' }, accessToken: 'atk' });
    renderRegister();

    await submitCode(userEvent.setup());

    await waitFor(() =>
      expect(mockLogEvent).toHaveBeenCalledWith({ type: 'policies_accepted', metadata: { path: 'registration' } })
    );
  });

  it('sets the current user from the completed challenge', () => {
    renderRegister();

    mocks.mfa.options!.onComplete({ accessToken: 'full', user: { id: 'u1' } });

    expect(mocks.setCurrentUser).toHaveBeenCalledWith({ id: 'u1' });
  });

  it('navigates to the first landing from the completed challenge', () => {
    renderRegister();

    mocks.mfa.options!.onComplete({ accessToken: 'full', user: { id: 'u1', firstLandingPath: '/some/route' } });

    expect(applyRedirect).toHaveBeenCalledWith(expect.anything(), '/some/route', '/');
  });

  it('lets an explicit redirectTo win over the first landing after the challenge', () => {
    window.history.replaceState(null, '', '/register?redirectTo=%2Fprojects%2Fp1');
    renderRegister();

    mocks.mfa.options!.onComplete({ accessToken: 'full', user: { id: 'u1', firstLandingPath: '/some/route' } });

    expect(applyRedirect).toHaveBeenCalledWith(expect.anything(), '/projects/p1', '/');
    window.history.replaceState(null, '', '/');
  });

  it.each([
    ['verify', 'error'],
    ['setup', 'info'],
  ] as const)('returns to the form with a %s notice when the challenge is cancelled', async (mode, toastKind) => {
    mocks.verifyOTC.mockResolvedValueOnce({ mfaRequired: true, userId: 'u1', accessToken: 'pending-tok' });
    renderRegister();
    await submitCode(userEvent.setup());
    await waitFor(() => expect(mocks.mfa.begin).toHaveBeenCalled());
    expect(screen.queryByTestId('register-form')).not.toBeInTheDocument();

    act(() => mocks.mfa.options!.onCancel!(mode));

    expect(await screen.findByTestId('register-form')).toBeInTheDocument();
    expect(mocks.toast[toastKind]).toHaveBeenCalledTimes(1);
  });
});

describe('Register - signup bot checks', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.formToken.data = 'form-tok-1';
    mocks.sendOTC.mockResolvedValue({ pendingToken: 'ptok-1' });
  });

  const fillAndSubmit = async (user: ReturnType<typeof userEvent.setup>) => {
    await fill(user, within(screen.getByTestId('register-username-input')).getByRole('textbox'), 'newbie');
    await fill(user, within(screen.getByTestId('register-email-input')).getByRole('textbox'), 'new@test.com');
    await user.click(within(screen.getByTestId('register-aup-tos-checkbox')).getByRole('checkbox'));
    await user.click(within(screen.getByTestId('register-age-checkbox')).getByRole('checkbox'));
    await user.click(screen.getByTestId('register-submit-btn'));
    await screen.findByTestId('register-otc-input');
  };

  it('sends the form token and an empty honeypot value with the initial code request', async () => {
    renderRegister();
    await fillAndSubmit(userEvent.setup());
    expect(mocks.sendOTC).toHaveBeenCalledWith({ email: 'new@test.com', formToken: 'form-tok-1', formExtra: '' });
  });

  it('submits immediately without a token when none is loaded', async () => {
    mocks.formToken.data = undefined;
    renderRegister();
    await fillAndSubmit(userEvent.setup());
    expect(mocks.formToken.refetch).not.toHaveBeenCalled();
    expect(mocks.sendOTC).toHaveBeenCalledWith({ email: 'new@test.com', formToken: undefined, formExtra: '' });
  });
});

describe('Register - product hint from redirectTo', () => {
  afterEach(() => {
    premiumNav.items = [];
    window.history.replaceState(null, '', '/');
  });

  it('names the product on the form step', () => {
    premiumNav.items = [{ path: '/product', label: 'Product' }];
    window.history.replaceState(null, '', '/register?redirectTo=%2Fproduct');
    renderRegister();
    expect(screen.getByTestId('auth-redirect-product-hint')).toHaveTextContent('auth.signUpToContinueTo');
  });

  // The hint already reads "Create an account to continue to <product>"; the generic line repeats it.
  it('shows one headline line, the product hint, on the form step', () => {
    premiumNav.items = [{ path: '/product', label: 'Product' }];
    window.history.replaceState(null, '', '/register?redirectTo=%2Fproduct');
    const { container } = renderRegister();
    expect(screen.queryByText('auth.createAccountDesc')).toBeNull();
    expect(container.querySelector('.register-subtitle')).toBeNull();
  });

  it('hides the hint once the code step is reached', async () => {
    vi.clearAllMocks();
    mocks.allowOpenRegistration = true;
    mocks.sendOTC.mockResolvedValue({ pendingToken: 'ptok-1' });
    premiumNav.items = [{ path: '/product', label: 'Product' }];
    window.history.replaceState(null, '', '/register?redirectTo=%2Fproduct');
    const user = userEvent.setup();
    renderRegister();
    expect(screen.getByTestId('auth-redirect-product-hint')).toBeInTheDocument();
    await fill(user, within(screen.getByTestId('register-username-input')).getByRole('textbox'), 'newbie');
    await fill(user, within(screen.getByTestId('register-email-input')).getByRole('textbox'), 'new@test.com');
    await user.click(within(screen.getByTestId('register-aup-tos-checkbox')).getByRole('checkbox'));
    await user.click(within(screen.getByTestId('register-age-checkbox')).getByRole('checkbox'));
    await user.click(screen.getByTestId('register-submit-btn'));
    await screen.findByTestId('register-otc-input');
    expect(screen.queryByTestId('auth-redirect-product-hint')).toBeNull();
    // The code step keeps its "code sent to" line; only the form step drops the generic headline.
    expect(screen.getByText('auth.codeSentTo')).toBeInTheDocument();
  });

  it('shows nothing without a product redirect', () => {
    premiumNav.items = [{ path: '/product', label: 'Product' }];
    window.history.replaceState(null, '', '/register');
    renderRegister();
    expect(screen.queryByTestId('auth-redirect-product-hint')).toBeNull();
    expect(screen.getByText('auth.createAccountDesc')).toBeInTheDocument();
  });

  it('keeps the generic headline for a redirect that is not a product', () => {
    premiumNav.items = [{ path: '/product', label: 'Product' }];
    window.history.replaceState(null, '', '/register?redirectTo=%2Fnew');
    renderRegister();
    expect(screen.queryByTestId('auth-redirect-product-hint')).toBeNull();
    expect(screen.getByText('auth.createAccountDesc')).toBeInTheDocument();
  });
});

describe('Register - public config unavailable', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.allowOpenRegistration = true;
    mocks.configLoading = false;
    mocks.configError = false;
    mocks.configMissingField = false;
  });

  const fillFormWithoutInvite = async (user: ReturnType<typeof userEvent.setup>) => {
    await fill(user, within(screen.getByTestId('register-username-input')).getByRole('textbox'), 'newbie');
    await fill(user, within(screen.getByTestId('register-email-input')).getByRole('textbox'), 'new@test.com');
    await user.click(within(screen.getByTestId('register-aup-tos-checkbox')).getByRole('checkbox'));
    await user.click(within(screen.getByTestId('register-age-checkbox')).getByRole('checkbox'));
  };

  const expectInviteRequired = async () => {
    renderRegister();
    expect(screen.getByLabelText(/^Invite code/)).toBeRequired();
    expect(screen.getByText('Invite code', { selector: 'label' })).toBeInTheDocument();
    expect(screen.queryByText('Invite code (optional)')).not.toBeInTheDocument();
    expect(screen.queryByTestId('register-invite-optional-hint')).not.toBeInTheDocument();
    expect(screen.getByTestId('register-join-waitlist-link')).toBeInTheDocument();
    expect(screen.getByTestId('register-google-btn')).not.toBeVisible();

    const user = userEvent.setup();
    await fillFormWithoutInvite(user);
    expect(screen.getByTestId('register-submit-btn')).toBeDisabled();
    expect(mocks.sendOTC).not.toHaveBeenCalled();

    await fill(user, within(screen.getByTestId('register-invite-input')).getByRole('textbox'), 'FRIEND1');
    expect(screen.getByTestId('register-submit-btn')).toBeEnabled();
  };

  it('requires an invite code when the config request failed', async () => {
    mocks.configError = true;
    await expectInviteRequired();
  });

  it('requires an invite code when the config has no allowOpenRegistration value', async () => {
    mocks.configMissingField = true;
    await expectInviteRequired();
  });
});
