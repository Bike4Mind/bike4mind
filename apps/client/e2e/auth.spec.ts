import type { APIRequestContext, Browser, Page } from '@playwright/test';
import { test, expect, openPageAs } from './fixtures';
import { TIMEOUTS } from './constants';
import { getTestUsers } from './helpers/test-users';
import { seedAuthOnPage } from './helpers/auth-seed';
import { apiCreateThrowawayUser, apiLoginViaOtc } from './helpers/api';
import { signInWithTotp } from './helpers/mfa';
import { BasePage } from './pages/BasePage';

test.describe('Authentication', () => {
  test('authenticated session loads the app', async ({ basePage, page }) => {
    const { user } = getTestUsers();
    await basePage.clearAllStorage();
    await seedAuthOnPage(page, { accessToken: user.accessToken, refreshToken: user.refreshToken });
    await page.goto('/new');
    await basePage.dismissModals();

    // Seeded auth should keep us in the app, not bounce to /login.
    await expect(page).not.toHaveURL(/.*login.*/);
  });

  test('logs in via the full OTC flow (email → emailed code → verify)', async ({
    basePage,
    loginPage,
    page,
    request,
  }) => {
    // Passwordless happy-path against a deployed env: email triggers /api/otc/send, code is read
    // back via the non-prod /api/test/otc-code endpoint (no mailbox). Requires E2E_CLEANUP_SECRET + non-prod stage.
    // Own user: that endpoint returns the LAST code sent to the email, so a parallel test sending to
    // the same address would hand this one a code the browser's pending token does not match.
    // The account is enrolled in MFA like every test account, so the code is followed by a TOTP code.
    const user = await apiCreateThrowawayUser(request, 'otcflow');
    await basePage.clearAllStorage();
    await signInWithTotp(loginPage, request, user.email);
    await basePage.dismissModals();

    await expect(page).not.toHaveURL(/.*login.*/);
  });

  test('shows error on invalid OTC code', async ({ basePage, loginPage, request }) => {
    // A real existing user's email so the flow reaches the OTC step deterministically.
    const user = await apiCreateThrowawayUser(request, 'otcinvalid');
    await basePage.clearAllStorage();
    await loginPage.goto();
    await loginPage.fillEmail(user.email);
    await loginPage.fillOtc('00000000');
    await loginPage.submitAndExpectFailure();

    await loginPage.expectErrorToast('Invalid code');
    await loginPage.expectLoginPage();
  });

  test('should redirect to login when accessing notebook without auth', async ({ basePage, page }) => {
    await basePage.clearAllStorage();
    await page.goto('/notebooks/67e0b7c5995108235f62b359');

    await expect(page).toHaveURL(/.*login.*/);
  });

  test('should logout successfully', async ({ basePage, navigationPage, page, request }) => {
    // Dedicated user keeps this self-contained; logout only revokes this seeded session (per-device).
    const user = await apiCreateThrowawayUser(request, 'logout');
    await basePage.clearAllStorage();
    await seedAuthOnPage(page, { accessToken: user.accessToken, refreshToken: user.refreshToken });
    await page.goto('/');
    await basePage.dismissModals();

    await navigationPage.logout();

    await expect(page).toHaveURL(/.*login.*/);
  });

  test('logout on one device leaves other devices signed in (per-device, #1194)', async ({ request }) => {
    // Pure API-level proof of the per-device contract, independent of the browser logout UI: two
    // sessions for the SAME user, log one out, the other must survive.
    const user = await apiCreateThrowawayUser(request, 'perdevice');

    // Session A is the one minted at user creation; session B is a second independent login. Reusing
    // the creation session as A keeps this to a single extra OTC round-trip (avoids OTC-send limits).
    const sessionA = { accessToken: user.accessToken, refreshToken: user.refreshToken };
    const sessionB = await apiLoginViaOtc(request, user.email);

    // Log out session A only. GET /api/logout reads the sid from A's bearer access token and
    // revokes just that session - no tokenVersion bump.
    const logoutRes = await request.get('/api/logout', {
      headers: { Authorization: `Bearer ${sessionA.accessToken}` },
    });
    expect(logoutRes.status()).toBe(200);

    // Session B's access token still authenticates - other devices stay signed in.
    const identifyB = await request.get('/api/identify', {
      headers: { Authorization: `Bearer ${sessionB.accessToken}` },
    });
    expect(identifyB.status()).toBe(200);

    // Session B can still refresh (its session is alive)...
    const refreshB = await request.post('/api/auth/refreshToken', { data: { token: sessionB.refreshToken } });
    expect(refreshB.status()).toBe(200);

    // ...while session A's refresh token is dead (its session was revoked).
    const refreshA = await request.post('/api/auth/refreshToken', { data: { token: sessionA.refreshToken } });
    expect(refreshA.status()).toBe(401);
  });

  test('log out of all other devices keeps the current one, revokes the rest (#1194)', async ({ request }) => {
    // "Log out other devices" (GitHub/Google model): keep the calling session, revoke every other.
    const user = await apiCreateThrowawayUser(request, 'logoutothers');
    const sessionA = { accessToken: user.accessToken, refreshToken: user.refreshToken };
    const sessionB = await apiLoginViaOtc(request, user.email);

    // Authenticated as session A -> A is kept, B is revoked. No tokenVersion bump.
    const res = await request.post('/api/users/me/sessions/revoke-others', {
      headers: { Authorization: `Bearer ${sessionA.accessToken}` },
    });
    expect(res.status()).toBe(200);

    // Current session A stays fully alive (still authenticates and can still refresh).
    const identifyA = await request.get('/api/identify', {
      headers: { Authorization: `Bearer ${sessionA.accessToken}` },
    });
    expect(identifyA.status()).toBe(200);
    const refreshA = await request.post('/api/auth/refreshToken', { data: { token: sessionA.refreshToken } });
    expect(refreshA.status()).toBe(200);

    // The other device's session is revoked - its refresh token can no longer mint tokens.
    const refreshB = await request.post('/api/auth/refreshToken', { data: { token: sessionB.refreshToken } });
    expect(refreshB.status()).toBe(401);
  });

  // Skipped: indexedDB is not cleared after logout. Covered by a manual test; re-enable once the fix lands.
  test.skip('should clear IndexedDB caches on logout', async ({ basePage, navigationPage, page, request }) => {
    const user = await apiCreateThrowawayUser(request, 'cachelogout');
    await basePage.clearAllStorage();
    await seedAuthOnPage(page, { accessToken: user.accessToken, refreshToken: user.refreshToken });
    await basePage.dismissModals();

    // Navigate to trigger data fetching (populates IndexedDB caches)
    await page.goto('/');
    await page.waitForLoadState('load');
    // Allow time for React Query persistence and Dexie WebSocket sync
    await page.waitForTimeout(TIMEOUTS.POST_ACTION);

    // Verify caches are populated before logout
    const cachesBefore = await page.evaluate(async () => {
      const hasReactQuery = await new Promise<boolean>(resolve => {
        const req = indexedDB.open('keyval-store');
        req.onsuccess = () => {
          const db = req.result;
          try {
            const tx = db.transaction('keyval', 'readonly');
            const get = tx.objectStore('keyval').get('reactQuery');
            get.onsuccess = () => resolve(get.result != null);
            get.onerror = () => resolve(false);
          } catch {
            resolve(false);
          } finally {
            db.close();
          }
        };
        req.onerror = () => resolve(false);
      });

      const hasDexie = await new Promise<boolean>(resolve => {
        const req = indexedDB.open('Bike4Mind');
        req.onsuccess = () => {
          const db = req.result;
          try {
            const storeNames = Array.from(db.objectStoreNames);
            if (storeNames.length === 0) {
              resolve(false);
              db.close();
              return;
            }
            const tx = db.transaction(storeNames, 'readonly');
            let totalCount = 0;
            let checked = 0;
            for (const name of storeNames) {
              const countReq = tx.objectStore(name).count();
              countReq.onsuccess = () => {
                totalCount += countReq.result;
                checked++;
                if (checked === storeNames.length) resolve(totalCount > 0);
              };
              countReq.onerror = () => {
                checked++;
                if (checked === storeNames.length) resolve(totalCount > 0);
              };
            }
          } catch {
            resolve(false);
          } finally {
            db.close();
          }
        };
        req.onerror = () => resolve(false);
      });

      return { hasReactQuery, hasDexie };
    });

    // At least one cache should be populated (React Query persistence or Dexie)
    const anyCachePopulated = cachesBefore.hasReactQuery || cachesBefore.hasDexie;

    console.log('Caches before logout:', cachesBefore);

    await navigationPage.logout();
    await expect(page).toHaveURL(/.*login.*/);

    // Allow time for async IDB clearing to complete
    await page.waitForTimeout(TIMEOUTS.UI_SETTLE);

    // Verify caches are cleared after logout
    const cachesAfter = await page.evaluate(async () => {
      const hasReactQuery = await new Promise<boolean>(resolve => {
        const req = indexedDB.open('keyval-store');
        req.onsuccess = () => {
          const db = req.result;
          try {
            const tx = db.transaction('keyval', 'readonly');
            const get = tx.objectStore('keyval').get('reactQuery');
            get.onsuccess = () => resolve(get.result != null);
            get.onerror = () => resolve(false);
          } catch {
            resolve(false);
          } finally {
            db.close();
          }
        };
        req.onerror = () => resolve(false);
      });

      const dexieRecordCount = await new Promise<number>(resolve => {
        const req = indexedDB.open('Bike4Mind');
        req.onsuccess = () => {
          const db = req.result;
          try {
            const storeNames = Array.from(db.objectStoreNames);
            if (storeNames.length === 0) {
              resolve(0);
              db.close();
              return;
            }
            const tx = db.transaction(storeNames, 'readonly');
            let totalCount = 0;
            let checked = 0;
            for (const name of storeNames) {
              const countReq = tx.objectStore(name).count();
              countReq.onsuccess = () => {
                totalCount += countReq.result;
                checked++;
                if (checked === storeNames.length) resolve(totalCount);
              };
              countReq.onerror = () => {
                checked++;
                if (checked === storeNames.length) resolve(totalCount);
              };
            }
          } catch {
            resolve(0);
          } finally {
            db.close();
          }
        };
        req.onerror = () => resolve(0);
      });

      return { hasReactQuery, dexieRecordCount };
    });

    expect(cachesAfter.hasReactQuery, 'React Query IDB cache should be cleared after logout').toBe(false);
    expect(cachesAfter.dexieRecordCount, 'Dexie tables should be empty after logout').toBe(0);

    // Confirms clearing works when caches existed; otherwise validates the post-logout state is clean.
    if (anyCachePopulated) {
      console.log('Confirmed: caches were populated before logout and cleared after.');
    }
  });

  test('should load fresh data after re-login (no stale cache)', async ({
    basePage,
    navigationPage,
    page,
    request,
  }) => {
    test.slow();
    // Dedicated user: logout revokes the seeded token, so we re-login below for a fresh one.
    const user = await apiCreateThrowawayUser(request, 'relogin');
    await basePage.clearAllStorage();
    // Seed auth, navigate to populate cache, then logout
    await seedAuthOnPage(page, { accessToken: user.accessToken, refreshToken: user.refreshToken });
    await page.goto('/');
    await basePage.dismissModals();
    await basePage.waitForLoaderToDisappear('mfa-enforcement-loading-message');
    await basePage.waitForLoaderToDisappear('sidenav-notebooks-loading-spinner');

    await navigationPage.logout();
    await expect(page).toHaveURL(/.*login.*/);

    const identifyPromise = page.waitForResponse(
      resp => resp.url().includes('/api/identify') && resp.status() === 200,
      { timeout: TIMEOUTS.ACTION }
    );

    // Logout revoked this seeded session, so re-login for a fresh one before re-seeding -
    // otherwise /api/identify rejects the dead session's token with 401.
    const fresh = await apiLoginViaOtc(request, user.email);
    // seedAuthOnPage loads '/', which fetches /api/identify. Read the body before any further
    // navigation: a new document discards the old one's response bodies.
    await seedAuthOnPage(page, { accessToken: fresh.accessToken, refreshToken: fresh.refreshToken });

    // The current user comes from the server, not a cache left over from before logout.
    const response = await identifyPromise;
    const body = (await response.json()) as { user?: { email?: string } };
    expect(body.user?.email?.toLowerCase()).toBe(user.email.toLowerCase());
  });
});

// The AUP/ToS consent gate. Every other spec's users are created with policies accepted, so this is
// the only place the /accept-policies screen actually renders.
test.describe('Accept policies screen', () => {
  // Not on the consent gate's allowlist (packages/server-utils/src/auth/consentGate.ts), unlike
  // /api/identify, so it shows whether the gate is up.
  const GATED_API = '/api/agents';

  const onAcceptPolicies = (url: URL) => url.pathname === '/accept-policies';

  // Unenrolled: MFA setup is behind the consent gate too, so an unconsented account can't enroll.
  const UNCONSENTED = { acceptedPolicies: false, mfa: 'unenrolled' } as const;

  async function apiStatus(request: APIRequestContext, path: string, accessToken: string) {
    const res = await request.get(path, { headers: { Authorization: `Bearer ${accessToken}` } });
    return { status: res.status(), body: res.ok() ? null : ((await res.json()) as Record<string, unknown>) };
  }

  /** An unconsented user signed in on a browser context of its own: BasePage remembers per page that
   *  a user has accepted, and fixture pages belong to users who already did. */
  async function signInUnconsented(
    browser: Browser,
    baseURL: string | undefined,
    request: APIRequestContext,
    label: string
  ) {
    const user = await apiCreateThrowawayUser(request, label, UNCONSENTED);
    const { page, close } = await openPageAs(browser, baseURL, { accessToken: user.accessToken, userId: user.userId });
    return { user, page, close };
  }

  async function expectSubmitGatedOnBothBoxes(page: Page) {
    const basePage = new BasePage(page);
    const policies = page.getByTestId('accept-policies-checkbox').getByRole('checkbox');
    const age = page.getByTestId('accept-age-checkbox').getByRole('checkbox');
    const submit = page.getByTestId('accept-policies-submit-btn');

    await expect(submit).toBeVisible({ timeout: TIMEOUTS.VISIBLE });
    await expect(submit).toBeDisabled();

    await basePage.checkMuiCheckbox(policies);
    await expect(submit).toBeDisabled();

    // Untick through the checkbox square too: the label's policy links sit over the input's center.
    await policies.click({ position: { x: 6, y: 6 } });
    await expect(policies).not.toBeChecked();
    await basePage.checkMuiCheckbox(age);
    await expect(submit).toBeDisabled();

    await basePage.checkMuiCheckbox(policies);
    await expect(submit).toBeEnabled({ timeout: TIMEOUTS.ELEMENT_STATE });
    return submit;
  }

  test('API calls are refused with 403 until the policies are accepted', async ({ request }) => {
    const user = await apiCreateThrowawayUser(request, 'aupapi', UNCONSENTED);

    const gated = await apiStatus(request, GATED_API, user.accessToken);
    expect(gated.status).toBe(403);
    expect(gated.body?.policyAcceptanceRequired).toBe(true);

    // Authenticated, just not consented: the allowlisted identify call still answers.
    expect((await apiStatus(request, '/api/identify', user.accessToken)).status).toBe(200);
  });

  test('sign-in lands on the screen; accepting returns to the app and survives a reload', async ({
    browser,
    baseURL,
    request,
  }) => {
    const { user, page, close } = await signInUnconsented(browser, baseURL, request, 'aupaccept');
    try {
      // Plants the refresh cookie too, so the reload below boots the session like a real browser.
      await seedAuthOnPage(page, { accessToken: user.accessToken, refreshToken: user.refreshToken });
      // A client-side router hop that lands about a second after 'load'. It keeps the page sign-in
      // was heading to (the app's default landing) as redirectTo.
      await page.waitForURL(onAcceptPolicies, { timeout: TIMEOUTS.NAVIGATION });
      const redirectTo = new URL(page.url()).searchParams.get('redirectTo');
      expect(redirectTo).toMatch(/^\//);

      const submit = await expectSubmitGatedOnBothBoxes(page);
      await submit.click();

      await page.waitForURL(url => url.pathname === redirectTo, { timeout: TIMEOUTS.NAVIGATION });
      expect((await apiStatus(request, GATED_API, user.accessToken)).status).toBe(200);

      // A cold load boots from the refresh cookie and reads the stamped user from the server.
      const identify = page.waitForResponse(resp => resp.url().includes('/api/identify') && resp.status() === 200, {
        timeout: TIMEOUTS.NAVIGATION,
      });
      await page.reload();
      await identify;
      await expect(page.getByTestId('profile-menu-card')).toBeVisible({ timeout: TIMEOUTS.NAVIGATION });
      expect(onAcceptPolicies(new URL(page.url()))).toBe(false);
      await expect(page.getByTestId('accept-policies-submit-btn')).toBeHidden();
    } finally {
      await close();
    }
  });

  test('accepting with no return path lands on the home page', async ({ browser, baseURL, request }) => {
    const { page, close } = await signInUnconsented(browser, baseURL, request, 'aupdirect');
    try {
      await page.goto('/accept-policies');
      await page.waitForURL(onAcceptPolicies, { timeout: TIMEOUTS.NAVIGATION });
      expect(new URL(page.url()).searchParams.get('redirectTo')).toBeNull();

      const submit = await expectSubmitGatedOnBothBoxes(page);
      await submit.click();

      await page.waitForURL(url => url.pathname === '/', { timeout: TIMEOUTS.NAVIGATION });
    } finally {
      await close();
    }
  });

  test('accepting returns to the page the user was opening', async ({ browser, baseURL, request }) => {
    const { page, close } = await signInUnconsented(browser, baseURL, request, 'aupredirect');
    try {
      await page.goto('/projects');
      await page.waitForURL(onAcceptPolicies, { timeout: TIMEOUTS.NAVIGATION });
      expect(new URL(page.url()).searchParams.get('redirectTo')).toBe('/projects');

      const submit = await expectSubmitGatedOnBothBoxes(page);
      await submit.click();

      await page.waitForURL(url => url.pathname === '/projects', { timeout: TIMEOUTS.NAVIGATION });
    } finally {
      await close();
    }
  });
});
