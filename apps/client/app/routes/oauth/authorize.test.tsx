import React from 'react';
import type { ReactNode } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach, Mock } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';

const mockNavigate = vi.fn();
let searchParams: Record<string, string | undefined>;

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => mockNavigate,
  useSearch: () => searchParams,
  Link: ({ children, search, ...props }: { children: React.ReactNode; search?: unknown; [key: string]: unknown }) => (
    <a
      {...(props as React.AnchorHTMLAttributes<HTMLAnchorElement>)}
      data-search={search !== undefined ? JSON.stringify(search) : undefined}
    >
      {children}
    </a>
  ),
}));

let mockAccessToken: string | null = 'tok';
vi.mock('@client/app/hooks/useAccessToken', () => ({
  useAccessToken: () => ({ accessToken: mockAccessToken, resetTokens: vi.fn() }),
}));

// The branded header reaches react-query through useLogoSettings/useConfig, which this suite
// does not stand up a QueryClientProvider for. The logo is not what any case here asserts.
vi.mock('@client/app/hooks/useGetLogo', () => ({ default: () => '/logo.png' }));

import OAuthAuthorizePage from './authorize';

const appTheme = extendTheme({ ...getThemeConfig() });
const TestWrapper = ({ children }: { children: ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

const renderPage = () => render(<OAuthAuthorizePage />, { wrapper: TestWrapper });

const REDIRECT = 'https://app.example/cb';

const MODES = ['light', 'dark'] as const;
const WCAG_AA_NORMAL_TEXT = 4.5;

const parseColor = (color: string): [number, number, number, number] => {
  const fn = color.match(/rgba?\(([^)]+)\)/);
  if (fn) {
    const parts = fn[1].split(',').map(part => parseFloat(part.trim()));
    return [parts[0], parts[1], parts[2], parts[3] ?? 1];
  }
  const hex = color.replace('#', '');
  return [parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16), 1];
};

// Both text tokens here are alpha-blended over the card, so flatten before measuring.
const relativeLuminance = (color: string, backdrop: string) => {
  const [r, g, b, a] = parseColor(color);
  const [br, bg, bb] = parseColor(backdrop);
  const channel = (value: number, base: number) => {
    const blended = (value * a + base * (1 - a)) / 255;
    return blended <= 0.03928 ? blended / 12.92 : Math.pow((blended + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * channel(r, br) + 0.7152 * channel(g, bg) + 0.0722 * channel(b, bb);
};

/**
 * WCAG 2.1 contrast of a text token against the consent card. The card is the outlined Sheet, which
 * Joy paints with background.surface - confirmed against the live preview, which measured #F4F7F9.
 */
const contrastOnCard = (mode: (typeof MODES)[number], token: 'primary' | 'icon') => {
  const palette = appTheme.colorSchemes[mode].palette;
  const card = palette.background.surface;
  const text = relativeLuminance(palette.text[token], card);
  const surface = relativeLuminance(card, card);
  const [lighter, darker] = text > surface ? [text, surface] : [surface, text];
  return (lighter + 0.05) / (darker + 0.05);
};

describe('OAuthAuthorizePage consent screen', () => {
  let originalLocation: Location;

  beforeEach(() => {
    vi.clearAllMocks();
    searchParams = {
      client_id: 'client-1',
      redirect_uri: REDIRECT,
      response_type: 'code',
      scope: 'openid email ai:generate',
      state: 'xyz-state',
      code_challenge: 'chal',
      code_challenge_method: 'S256',
    };
    originalLocation = window.location;
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { href: '', pathname: '/oauth/authorize', search: '' },
    });
  });

  afterEach(() => {
    Object.defineProperty(window, 'location', { configurable: true, value: originalLocation });
  });

  // First /code call yields consent_required; the second (Allow) yields a code.
  const primeConsentThenCode = () => {
    (global.fetch as unknown as Mock)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ consent_required: true, client_name: 'VibesWire', scopes: ['openid', 'ai:generate'] }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ code: 'the-code' }),
      });
  };

  it('renders the consent screen listing each requested scope', async () => {
    global.fetch = vi.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ consent_required: true, client_name: 'VibesWire', scopes: ['openid', 'ai:generate'] }),
    });

    renderPage();

    expect(await screen.findByText('Authorize VibesWire')).toBeInTheDocument();
    const list = screen.getByTestId('oauth-consent-scopes');
    expect(list).toHaveTextContent('openid');
    expect(list).toHaveTextContent('ai:generate');
    expect(screen.getByTestId('oauth-consent-allow-btn')).toBeInTheDocument();
    expect(screen.getByTestId('oauth-consent-deny-btn')).toBeInTheDocument();
  });

  it('renders the revoke-hint link pointing to Security > Approved apps', async () => {
    global.fetch = vi.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ consent_required: true, client_name: 'VibesWire', scopes: ['openid'] }),
    });

    renderPage();

    await screen.findByTestId('oauth-consent-scopes');
    const hint = screen.getByTestId('oauth-consent-revoke-hint-link');
    expect(hint).toBeInTheDocument();
    expect(hint).toHaveAttribute('to', '/profile');
    expect(hint).toHaveAttribute('data-search', JSON.stringify({ tab: 'security' }));
  });

  it('shows a plain-language label with the raw scope id kept beside it', async () => {
    global.fetch = vi.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ consent_required: true, client_name: 'VibesWire', scopes: ['openid'] }),
    });

    renderPage();

    const list = await screen.findByTestId('oauth-consent-scopes');
    expect(list).toHaveTextContent('Confirm who you are');
    // The id stays on screen: the wording is an aid, not a replacement for what is granted.
    // Deliberately a scope whose id is NOT a substring of its label - asserting on 'email'
    // against 'See your email address' would pass even with the id removed.
    expect(list).toHaveTextContent('openid');
  });

  it('still renders a scope it has no label for, rather than dropping it', async () => {
    // The server validates scopes against the client registration, not against the label map, so
    // a newly registered scope arrives unmapped. Hiding it would show the user fewer permissions
    // than the client actually receives.
    global.fetch = vi.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ consent_required: true, client_name: 'VibesWire', scopes: ['openid', 'billing:write'] }),
    });

    renderPage();

    await screen.findByTestId('oauth-consent-scopes');
    expect(screen.getAllByTestId('oauth-consent-scope')).toHaveLength(2);
    expect(screen.getByTestId('oauth-consent-scopes')).toHaveTextContent('billing:write');
  });

  it('on Allow, re-requests with consent and redirects to the client with the code and preserved state', async () => {
    global.fetch = vi.fn();
    primeConsentThenCode();

    renderPage();

    const allow = await screen.findByTestId('oauth-consent-allow-btn');
    fireEvent.click(allow);

    await waitFor(() => expect(window.location.href).not.toBe(''));

    // Second call carried consent: true.
    const secondBody = JSON.parse((global.fetch as unknown as Mock).mock.calls[1][1].body);
    expect(secondBody.consent).toBe(true);

    const url = new URL(window.location.href);
    expect(url.origin + url.pathname).toBe(REDIRECT);
    expect(url.searchParams.get('code')).toBe('the-code');
    expect(url.searchParams.get('state')).toBe('xyz-state');
  });

  it('shows no host, delta or ceiling picker to a relying party', async () => {
    global.fetch = vi.fn();
    primeConsentThenCode();
    renderPage();

    await screen.findByTestId('oauth-consent-scopes');
    expect(screen.queryByTestId('oauth-consent-client-host')).not.toBeInTheDocument();
    expect(screen.queryByTestId('oauth-consent-ceiling-select')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('oauth-consent-allow-btn'));
    await waitFor(() => expect(window.location.href).not.toBe(''));
    expect(JSON.parse((global.fetch as unknown as Mock).mock.calls[1][1].body)).not.toHaveProperty('exposure_ceiling');
  });

  it('on Deny, redirects to the client with error=access_denied and preserved state, minting nothing', async () => {
    global.fetch = vi.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ consent_required: true, client_name: 'VibesWire', scopes: ['openid', 'ai:generate'] }),
    });

    renderPage();

    const deny = await screen.findByTestId('oauth-consent-deny-btn');
    fireEvent.click(deny);

    const url = new URL(window.location.href);
    expect(url.origin + url.pathname).toBe(REDIRECT);
    expect(url.searchParams.get('error')).toBe('access_denied');
    expect(url.searchParams.get('state')).toBe('xyz-state');
    expect(url.searchParams.get('code')).toBeNull();
    // Deny does not call /code again.
    expect((global.fetch as unknown as Mock).mock.calls).toHaveLength(1);
  });
});

describe('OAuthAuthorizePage MCP connector parameters', () => {
  let originalLocation: Location;
  const ISS = 'https://app.example';

  beforeEach(() => {
    vi.clearAllMocks();
    searchParams = {
      client_id: 'https://claude.example/client.json',
      redirect_uri: REDIRECT,
      response_type: 'code',
      state: 'xyz-state',
      code_challenge: 'chal',
      code_challenge_method: 'S256',
      resource: `${ISS}/mcp`,
    };
    originalLocation = window.location;
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { href: '', pathname: '/oauth/authorize', search: '' },
    });
  });

  afterEach(() => {
    Object.defineProperty(window, 'location', { configurable: true, value: originalLocation });
  });

  it('passes resource through, leaves scope to the server, and returns iss with the code (RFC 9207)', async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ code: 'c1', iss: ISS }) });

    renderPage();
    await waitFor(() => expect(window.location.href).not.toBe(''));

    const body = JSON.parse((global.fetch as unknown as Mock).mock.calls[0][1].body);
    expect(body.resource).toBe(`${ISS}/mcp`);
    expect(body.scope).toBeUndefined();
    const url = new URL(window.location.href);
    expect(url.searchParams.get('code')).toBe('c1');
    expect(url.searchParams.get('iss')).toBe(ISS);
  });

  it('returns iss on a denial too', async () => {
    global.fetch = vi.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ consent_required: true, client_name: 'Claude', scopes: ['me:read'], iss: ISS }),
    });

    renderPage();
    fireEvent.click(await screen.findByTestId('oauth-consent-deny-btn'));

    const url = new URL(window.location.href);
    expect(url.searchParams.get('error')).toBe('access_denied');
    expect(url.searchParams.get('iss')).toBe(ISS);
  });

  const connectorConsent = (overrides: Record<string, unknown> = {}) => ({
    consent_required: true,
    client_name: 'Claude',
    client_host: 'claude.example',
    scopes: ['me:read', 'artifacts:publish'],
    granted_scopes: [],
    exposure_ceiling: 'private',
    ceiling_options: ['private', 'organization', 'public'],
    iss: ISS,
    ...overrides,
  });
  const primeConnector = (overrides: Record<string, unknown> = {}) => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => connectorConsent(overrides) })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ code: 'c1', iss: ISS }) });
  };

  it('shows the client host before the name the client gives itself', async () => {
    primeConnector();
    renderPage();

    const host = await screen.findByTestId('oauth-consent-client-host');
    const name = screen.getByTestId('oauth-consent-client-name');
    expect(host).toHaveTextContent('claude.example');
    expect(name).toHaveTextContent('Claude');
    expect(host.compareDocumentPosition(name) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByTestId('oauth-consent-scopes')).toHaveTextContent(
      'Publish, republish and unpublish your artifacts as web pages'
    );
  });

  it('splits a step-up into new and already allowed permissions', async () => {
    primeConnector({ scopes: ['me:read', 'notebooks:read'], granted_scopes: ['me:read'] });
    renderPage();

    const added = await screen.findByTestId('oauth-consent-new-scopes');
    const existing = screen.getByTestId('oauth-consent-existing-scopes');
    expect(added).toHaveTextContent('notebooks:read');
    expect(added).not.toHaveTextContent('me:read');
    expect(existing).toHaveTextContent('me:read');
    expect(screen.queryByTestId('oauth-consent-scopes')).not.toBeInTheDocument();
  });

  it('lists a scope the grant already holds even when this request does not ask for it', async () => {
    primeConnector({ scopes: ['me:read', 'notebooks:read'], granted_scopes: ['artifacts:publish'] });
    renderPage();

    const added = await screen.findByTestId('oauth-consent-new-scopes');
    const existing = screen.getByTestId('oauth-consent-existing-scopes');
    expect(added).toHaveTextContent('me:read');
    expect(added).toHaveTextContent('notebooks:read');
    expect(existing).toHaveTextContent('artifacts:publish');
  });

  it('shows only the already allowed list when every requested scope is granted', async () => {
    primeConnector({ scopes: ['me:read'], granted_scopes: ['me:read', 'artifacts:publish'] });
    renderPage();

    const existing = await screen.findByTestId('oauth-consent-existing-scopes');
    expect(existing).toHaveTextContent('me:read');
    expect(existing).toHaveTextContent('artifacts:publish');
    expect(screen.queryByTestId('oauth-consent-new-scopes')).not.toBeInTheDocument();
    expect(screen.queryByText('New permissions')).not.toBeInTheDocument();
  });

  it('defaults the ceiling to private and posts the chosen one with consent', async () => {
    primeConnector();
    renderPage();

    const priv = (await screen.findByTestId('oauth-consent-ceiling-private')) as HTMLInputElement;
    expect(priv.checked).toBe(true);
    fireEvent.click(screen.getByTestId('oauth-consent-ceiling-organization'));
    fireEvent.click(screen.getByTestId('oauth-consent-allow-btn'));
    await waitFor(() => expect(window.location.href).not.toBe(''));

    const body = JSON.parse((global.fetch as unknown as Mock).mock.calls[1][1].body);
    expect(body).toMatchObject({ consent: true, exposure_ceiling: 'organization' });
  });

  it('preselects the ceiling the grant already holds', async () => {
    primeConnector({ exposure_ceiling: 'public' });
    renderPage();
    expect(((await screen.findByTestId('oauth-consent-ceiling-public')) as HTMLInputElement).checked).toBe(true);
  });

  it('disables the ceilings above private for an account without paid standing', async () => {
    primeConnector({ ceiling_options: ['private'], exposure_ceiling: 'organization' });
    renderPage();

    const priv = (await screen.findByTestId('oauth-consent-ceiling-private')) as HTMLInputElement;
    expect(priv.checked).toBe(true);
    expect(screen.getByTestId('oauth-consent-ceiling-organization')).toBeDisabled();
    expect(screen.getByTestId('oauth-consent-ceiling-public')).toBeDisabled();
    expect(screen.getByTestId('oauth-consent-ceiling-upgrade-note')).toBeInTheDocument();
    expect(screen.queryByTestId('oauth-consent-unverified')).not.toBeInTheDocument();
  });

  it('flags an unverified app and holds it to private without an upgrade note', async () => {
    primeConnector({ ceiling_options: ['private'], client_verified: false });
    renderPage();

    expect(await screen.findByTestId('oauth-consent-unverified')).toHaveTextContent('not verified');
    expect(screen.getByTestId('oauth-consent-ceiling-organization')).toBeDisabled();
    expect(screen.queryByTestId('oauth-consent-ceiling-upgrade-note')).not.toBeInTheDocument();
  });

  it("names a registered app's redirect host and lists the scopes it will not get", async () => {
    primeConnector({
      client_host: 'chatgpt.example',
      scopes: ['me:read'],
      withheld_scopes: ['ai:chat'],
      ceiling_options: ['private'],
      client_verified: false,
    });
    renderPage();

    expect(await screen.findByTestId('oauth-consent-client-host')).toHaveTextContent('chatgpt.example');
    expect(screen.getByTestId('oauth-consent-withheld-scopes')).toHaveTextContent('ai:chat');
    expect(screen.getByTestId('oauth-consent-scopes')).not.toHaveTextContent('ai:chat');
  });
  describe('credit-spending opt-in', () => {
    const spendingConsent = (overrides: Record<string, unknown> = {}) =>
      primeConnector({
        scopes: ['me:read', 'ai:chat', 'ai:generate'],
        spending_scopes: ['ai:chat', 'ai:generate'],
        monthly_spend_cap: null,
        ...overrides,
      });
    const postedBody = () => JSON.parse((global.fetch as unknown as Mock).mock.calls[1][1].body);

    it('shows each spending scope unchecked and keeps it out of the plain list', async () => {
      spendingConsent();
      renderPage();

      const chat = (await screen.findByTestId('oauth-consent-spending-ai:chat')) as HTMLInputElement;
      const generate = screen.getByTestId('oauth-consent-spending-ai:generate') as HTMLInputElement;
      expect(chat.checked).toBe(false);
      expect(generate.checked).toBe(false);
      expect(screen.getByTestId('oauth-consent-scopes')).not.toHaveTextContent('ai:chat');
      expect(screen.queryByTestId('oauth-consent-spend-cap-input')).not.toBeInTheDocument();
    });

    it('posts no spending scope on a bare Allow', async () => {
      spendingConsent();
      renderPage();

      fireEvent.click(await screen.findByTestId('oauth-consent-allow-btn'));
      await waitFor(() => expect((global.fetch as unknown as Mock).mock.calls).toHaveLength(2));
      expect(postedBody()).not.toHaveProperty('spending_scopes');
      expect(postedBody()).not.toHaveProperty('monthly_spend_cap');
    });

    it('asks for a cap once a spending scope is ticked and holds Allow until it is valid', async () => {
      spendingConsent();
      renderPage();

      fireEvent.click(await screen.findByTestId('oauth-consent-spending-ai:chat'));
      const capInput = screen.getByTestId('oauth-consent-spend-cap-input');
      const allow = screen.getByTestId('oauth-consent-allow-btn');
      expect(allow).toBeDisabled();

      fireEvent.change(capInput, { target: { value: '0' } });
      expect(allow).toBeDisabled();

      fireEvent.change(capInput, { target: { value: '750' } });
      expect(allow).not.toBeDisabled();
      fireEvent.click(allow);
      await waitFor(() => expect((global.fetch as unknown as Mock).mock.calls).toHaveLength(2));
      expect(postedBody()).toMatchObject({ consent: true, spending_scopes: ['ai:chat'], monthly_spend_cap: 750 });
    });

    it('prefills the cap the grant already has', async () => {
      spendingConsent({ monthly_spend_cap: 300 });
      renderPage();

      fireEvent.click(await screen.findByTestId('oauth-consent-spending-ai:generate'));
      expect(screen.getByTestId('oauth-consent-spend-cap-input')).toHaveValue(300);
      expect(screen.getByTestId('oauth-consent-allow-btn')).not.toBeDisabled();
    });

    it('holds Allow when the request asks only for spending scopes and none is ticked', async () => {
      spendingConsent({ scopes: ['ai:chat'], spending_scopes: ['ai:chat'] });
      renderPage();

      expect(await screen.findByTestId('oauth-consent-allow-btn')).toBeDisabled();
    });
  });
});

describe('OAuthAuthorizePage scope label readability', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    searchParams = { client_id: 'client-1', redirect_uri: REDIRECT, response_type: 'code' };
  });

  it('gives the plain-language label an explicit colour instead of the dim body-sm default', async () => {
    global.fetch = vi.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ consent_required: true, client_name: 'VibesWire', scopes: ['openid'] }),
    });

    renderPage();

    // Joy resolves body-sm to text.tertiary. Shipping that default made the explanation the least
    // readable text on the card, dimmer than the raw id beneath it, so the token is pinned here.
    const label = await screen.findByTestId('oauth-consent-scope-label');
    const color = getComputedStyle(label).color;
    expect(color).toContain('text-primary');
    expect(color).not.toContain('text-tertiary');
  });

  it.each(MODES)('%s: the label clears WCAG AA against the consent card', mode => {
    expect(contrastOnCard(mode, 'primary')).toBeGreaterThanOrEqual(WCAG_AA_NORMAL_TEXT);
  });

  it('gives the authorization-failure message a readable colour too', async () => {
    // Pre-existing, outside this PR's original diff, but the identical defect in the same file:
    // an unreadable error is worse than an unreadable label, so it is fixed alongside.
    global.fetch = vi.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ error: 'invalid_client', error_description: 'Unknown client' }),
    });

    renderPage();

    const message = await screen.findByTestId('oauth-error-message');
    expect(message).toHaveTextContent('Unknown client');
    expect(getComputedStyle(message).color).toContain('text-primary');
  });

  it.each(MODES)('%s: the measurement rejects a token below AA', mode => {
    // Positive control. Without it the assertion above could pass against any token and prove
    // nothing. text.tertiary used to serve here, until the theme raised it to AA (contrast.test.ts);
    // text.icon is a non-text token held only to 3:1, so it still sits below the text bar.
    expect(contrastOnCard(mode, 'icon')).toBeLessThan(WCAG_AA_NORMAL_TEXT);
  });
});

describe('OAuthAuthorizePage signed-out routing', () => {
  let originalLocation: Location;
  const AUTHORIZE_SEARCH = '?client_id=client-1&response_type=code';

  beforeEach(() => {
    vi.clearAllMocks();
    global.fetch = vi.fn();
    originalLocation = window.location;
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { href: '', pathname: '/oauth/authorize', search: AUTHORIZE_SEARCH },
    });
  });

  afterEach(() => {
    mockAccessToken = 'tok';
    Object.defineProperty(window, 'location', { configurable: true, value: originalLocation });
  });

  const base = { client_id: 'client-1', redirect_uri: REDIRECT, response_type: 'code' };

  it('sends a signed-out visitor with screen_hint=signup to /register, keeping redirectTo', () => {
    mockAccessToken = null;
    searchParams = { ...base, screen_hint: 'signup' };
    renderPage();
    expect(mockNavigate).toHaveBeenCalledWith({
      to: '/register',
      search: { redirectTo: `/oauth/authorize${AUTHORIZE_SEARCH}` },
    });
  });

  it.each([undefined, 'login', 'SIGNUP'])('sends a signed-out visitor to /login when screen_hint is %s', hint => {
    mockAccessToken = null;
    searchParams = { ...base, screen_hint: hint };
    renderPage();
    expect(mockNavigate).toHaveBeenCalledWith({
      to: '/login',
      search: { redirectTo: `/oauth/authorize${AUTHORIZE_SEARCH}` },
    });
  });

  it('ignores screen_hint for a signed-in user and requests the code', async () => {
    (global.fetch as unknown as Mock).mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ code: 'c' }),
    });
    searchParams = { ...base, screen_hint: 'signup' };
    renderPage();
    await waitFor(() => expect(global.fetch).toHaveBeenCalled());
    expect(mockNavigate).not.toHaveBeenCalled();
  });
});
