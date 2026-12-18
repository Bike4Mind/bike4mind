import { createHash, randomBytes } from 'node:crypto';
import type { BrowserContext, Page } from '@playwright/test';
import { test, expect, openPageAs } from './fixtures';
import { TIMEOUTS } from './constants';
import { apiAcceptPolicies, apiCreateThrowawayUser } from './helpers/api';
import { signInThroughForm } from './helpers/signInThroughForm';
import { getTestUsers } from './helpers/test-users';
import { bypassTurnstile } from './helpers/turnstile';
import { fetchWithWafBypass, installWafBypass, wafBypassHeaders } from './helpers/waf-bypass';
import { LoginPage } from './pages/LoginPage';
import { ProfilePage } from './pages/ProfilePage';

// OAuth sign-in through /oauth/authorize for an admin-registered (relying-party) client, which gets the
// consent screen; first-party clients skip it (decideConsent in server/auth/oauthConsent.ts). There is
// no real client server: the redirect URI is stubbed with page.route and read back from the URL.
const APP_URL = process.env.API_URL || 'http://localhost:3000';
const CALLBACK_URI = `${APP_URL}/e2e-oauth-authorize-callback`;
const CLIENT_NAME = `E2E Authorize RP ${Date.now()}`;
// The identity scopes every admin-registered client is created with.
const SCOPES = ['openid', 'email', 'profile'];

// The admin project's storageState carries the admin's refresh cookie; a context opened without an
// explicit empty state would sign in as the admin instead of starting signed out.
const NO_SESSION = { cookies: [], origins: [] };

let clientId = '';
let clientSecret = '';
// The user who signs in from a signed-out browser and allows the client; later tests reuse the same
// browser to check that the consent is remembered. Each run makes a new user, so no grant leaks in.
let allowContext: BrowserContext | null = null;
let allowPage: Page | null = null;

function newPkce() {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

function authorizeUrl(state: string, challenge: string, extra: Record<string, string> = {}) {
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: CALLBACK_URI,
    response_type: 'code',
    scope: SCOPES.join(' '),
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    ...extra,
  });
  return `/oauth/authorize?${params.toString()}`;
}

async function stubClient(page: Page) {
  await page.route(`${CALLBACK_URI}**`, route =>
    route.fulfill({ status: 200, contentType: 'text/html', body: '<p>relying party</p>' })
  );
}

/** Waits for the browser to land on the stubbed redirect URI and returns its query parameters. */
async function callbackParams(page: Page) {
  await page.waitForURL(url => url.toString().startsWith(CALLBACK_URI), { timeout: TIMEOUTS.NAVIGATION });
  return new URL(page.url()).searchParams;
}

async function expectConsentScreen(page: Page) {
  await expect(page.getByRole('heading', { name: `Authorize ${CLIENT_NAME}` })).toBeVisible({
    timeout: TIMEOUTS.NAVIGATION,
  });
  const scopes = page.getByTestId('oauth-consent-scopes').getByTestId('oauth-consent-scope');
  await expect(scopes).toHaveCount(SCOPES.length);
  for (const scope of SCOPES) {
    await expect(
      scopes.getByTestId('oauth-consent-scope-id').filter({ hasText: new RegExp(`^${scope}$`) })
    ).toHaveCount(1);
  }
}

test.describe.serial('OAuth sign-in through /oauth/authorize', () => {
  test('admin registers a relying-party client', async ({ page, basePage }) => {
    await page.goto('/admin?tab=oauth-clients');
    await page.waitForLoadState('domcontentloaded');
    await basePage.dismissModals();
    await expect(page.getByTestId('oauth-clients-tab')).toBeVisible({ timeout: TIMEOUTS.NAVIGATION });

    await page.getByTestId('oauth-client-add-btn').click();
    await page.getByTestId('oauth-client-name-input').fill(CLIENT_NAME);
    await page.getByTestId('oauth-client-redirect-uris-input').fill(CALLBACK_URI);
    await page.getByTestId('oauth-client-create-submit-btn').click();

    await expect(page.getByTestId('oauth-client-secret-modal')).toBeVisible();
    clientId = await page.getByTestId('oauth-client-secret-modal-client-id-value').inputValue();
    clientSecret = await page.getByTestId('oauth-client-secret-modal-secret-value').inputValue();
    expect(clientId).not.toBe('');
    expect(clientSecret).not.toBe('');
    await page.getByTestId('oauth-client-secret-done-btn').click();
    await expect(page.getByTestId(`oauth-client-name-${clientId}`)).toHaveText(CLIENT_NAME);
  });

  test('a signed-out user signs in, sees the consent screen, allows, and the code exchanges for a token', async ({
    browser,
    baseURL,
    request,
  }) => {
    const user = await apiCreateThrowawayUser(request, 'oauthallow');
    await apiAcceptPolicies(request, user.accessToken);
    allowContext = await browser.newContext({ baseURL, storageState: NO_SESSION });
    await installWafBypass(allowContext);
    allowPage = await allowContext.newPage();
    const page = allowPage;
    await bypassTurnstile(page);
    await stubClient(page);

    const pkce = newPkce();
    const authorizePath = authorizeUrl('e2e-allow', pkce.challenge);
    await page.goto(authorizePath);
    await page.waitForURL(url => url.pathname === '/login', { timeout: TIMEOUTS.NAVIGATION });
    expect(new URL(page.url()).searchParams.get('redirectTo')).toBe(authorizePath);

    await signInThroughForm(page, new LoginPage(page), request, user.email, { openLogin: false });
    await expect(page).toHaveURL(/\/oauth\/authorize\?/, { timeout: TIMEOUTS.NAVIGATION });
    await expectConsentScreen(page);

    await page.getByTestId('oauth-consent-allow-btn').click();
    const params = await callbackParams(page);
    expect(params.get('state')).toBe('e2e-allow');
    expect(params.get('error')).toBeNull();
    const code = params.get('code');
    expect(code).toBeTruthy();

    const token = await request.post(`${APP_URL}/api/oauth/token`, {
      headers: wafBypassHeaders(),
      data: {
        grant_type: 'authorization_code',
        code,
        redirect_uri: CALLBACK_URI,
        client_id: clientId,
        client_secret: clientSecret,
        code_verifier: pkce.verifier,
      },
    });
    expect(token.status(), await token.text()).toBe(200);
    const body = (await token.json()) as { access_token?: string; id_token?: string };
    expect(body.access_token).toBeTruthy();
    expect(body.id_token).toBeTruthy();
  });

  test('a second visit with the same scopes skips the consent screen', async () => {
    test.skip(!allowPage, 'needs the browser that allowed the client');
    const page = allowPage!;
    // The page navigates away as soon as the code arrives, so the body is read through a route
    // rather than from the finished response.
    const minted: { code?: string; consent_required?: boolean }[] = [];
    await page.route('**/api/oauth/code', async route => {
      const response = await fetchWithWafBypass(route);
      minted.push(await response.json());
      await route.fulfill({ response });
    });
    await page.goto(authorizeUrl('e2e-again', newPkce().challenge));

    const params = await callbackParams(page);
    expect(params.get('state')).toBe('e2e-again');
    expect(minted).toHaveLength(1);
    expect(minted[0].consent_required).toBeUndefined();
    expect(params.get('code')).toBe(minted[0].code);
    await page.unroute('**/api/oauth/code');
  });

  test('prompt=consent shows the consent screen again', async () => {
    test.skip(!allowPage, 'needs the browser that allowed the client');
    const page = allowPage!;
    await page.goto(authorizeUrl('e2e-prompt', newPkce().challenge, { prompt: 'consent' }));
    await expectConsentScreen(page);

    await page.getByTestId('oauth-consent-allow-btn').click();
    const params = await callbackParams(page);
    expect(params.get('state')).toBe('e2e-prompt');
    expect(params.get('code')).toBeTruthy();
  });

  test('the allowed app is listed under Profile > Security > Approved apps', async () => {
    test.skip(!allowPage, 'needs the browser that allowed the client');
    const page = allowPage!;
    const profilePage = new ProfilePage(page);
    await profilePage.gotoProfile();
    await profilePage.clickTab('security');
    const section = page.getByTestId('security-approved-apps-section');
    await expect(section.getByText(CLIENT_NAME, { exact: true })).toBeVisible({ timeout: TIMEOUTS.NAVIGATION });
    await expect(section.getByTestId(`approved-app-revoke-btn-${clientId}`)).toBeVisible();
  });

  test('Deny returns access_denied with the state and no code', async ({ browser, baseURL, request }) => {
    const user = await apiCreateThrowawayUser(request, 'oauthdeny');
    await apiAcceptPolicies(request, user.accessToken);
    const { page, close } = await openPageAs(browser, baseURL, user, { storageState: NO_SESSION });
    try {
      await stubClient(page);
      await page.goto(authorizeUrl('e2e-deny', newPkce().challenge));
      await expectConsentScreen(page);

      await page.getByTestId('oauth-consent-deny-btn').click();
      const params = await callbackParams(page);
      expect(params.get('error')).toBe('access_denied');
      expect(params.get('state')).toBe('e2e-deny');
      expect(params.get('code')).toBeNull();
    } finally {
      await close();
    }
  });

  test('a scope the client is not registered for shows an error instead of the consent screen', async ({
    browser,
    baseURL,
    request,
  }) => {
    const user = await apiCreateThrowawayUser(request, 'oauthscope');
    await apiAcceptPolicies(request, user.accessToken);
    const { page, close } = await openPageAs(browser, baseURL, user, { storageState: NO_SESSION });
    try {
      await page.goto(
        authorizeUrl('e2e-scope', newPkce().challenge, { scope: [...SCOPES, 'notebooks:write'].join(' ') })
      );
      await expect(page.getByTestId('oauth-error-message')).toContainText('notebooks:write', {
        timeout: TIMEOUTS.NAVIGATION,
      });
      await expect(page.getByTestId('oauth-consent-allow-btn')).toHaveCount(0);
    } finally {
      await close();
    }
  });

  test.afterAll(async ({ browser, baseURL }) => {
    await allowContext?.close();
    if (!clientId) return;
    const { page, close } = await openPageAs(browser, baseURL, getTestUsers().admin);
    try {
      await page.goto('/admin?tab=oauth-clients');
      await page.getByTestId(`oauth-client-toggle-${clientId}`).click({ timeout: TIMEOUTS.NAVIGATION });
      // Deactivate stays disabled until an admin reason is picked.
      await page.getByTestId('oauth-client-deactivate-modal-reason-input-preset-0').click();
      await page.getByTestId('oauth-client-deactivate-confirm-btn').click();
      await expect(page.getByTestId(`oauth-client-toggle-${clientId}`)).not.toBeChecked();
    } finally {
      await close();
    }
  });
});
