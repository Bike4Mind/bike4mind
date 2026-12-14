import type { APIRequestContext, Page } from '@playwright/test';
import { test, expect, openPageAs } from './fixtures';
import { TIMEOUTS } from './constants';
import { apiCreateSession, apiCreateThrowawayUser, apiDeleteSession } from './helpers/api';
import { signInThroughForm } from './helpers/signInThroughForm';
import { installWafBypass } from './helpers/waf-bypass';
import { bypassTurnstile } from './helpers/turnstile';
import { BasePage } from './pages/BasePage';
import { LoginPage } from './pages/LoginPage';
import { NotebookPage } from './pages/NotebookPage';

/**
 * Sharing a chat and answering the invite on /share/$id, the signed-in invite page (not the
 * published-artifact pages under /api/publish).
 *
 * Each test mints its own owner and guest, so every share starts from a fresh send budget and each
 * sidenav holds only that test's chat. Chats are seeded through the API, so no test calls a model,
 * and shares go by link or by username only: sharing by email sends real mail.
 */

const API_URL = process.env.API_URL || 'http://localhost:3000';
// A context opened without an explicit empty state would carry the project's signed-in session.
const NO_SESSION = { cookies: [], origins: [] };

type User = Awaited<ReturnType<typeof apiCreateThrowawayUser>>;

const runId = () => `${Date.now().toString().slice(-6)}${Math.floor(Math.random() * 100)}`;

/** Opens the Share modal from the chat's sidebar menu. The menu item has a class but no test id. */
async function openShareModal(page: Page, chatName: string) {
  const row = new NotebookPage(page).sessionRow(chatName);
  await expect(row).toBeVisible({ timeout: TIMEOUTS.NAVIGATION });
  await row.hover();
  await page.locator('[data-testid="sidenav-item-menu-btn"]:visible').first().click();
  await page.locator('.sidenav-item-menuitem-share').click();
  await expect(page.getByTestId('share-modal-link-tab')).toBeVisible({ timeout: TIMEOUTS.MODAL });
}

/** Generates a link on the By Link tab and returns its `/share/<inviteId>` path. */
async function generateShareLink(page: Page): Promise<string> {
  await page.getByTestId('share-modal-link-tab').click();
  await page.getByTestId('share-modal-submit-button').click();
  const link = page.getByTestId('share-modal-generated-link');
  await expect(link).toHaveText(/\/share\/[^/,\s]+$/, { timeout: TIMEOUTS.ACTION });
  return new URL((await link.textContent())!.trim()).pathname;
}

/** The guest's pending invite for this chat, read the way the inbox reads it. */
async function pendingInviteFor(request: APIRequestContext, user: User, sessionId: string) {
  const response = await request.get(`${API_URL}/api/users/${user.userId}/userInvites`, {
    headers: { Authorization: `Bearer ${user.accessToken}` },
  });
  expect(response.ok(), 'GET userInvites').toBeTruthy();
  const { data } = (await response.json()) as { data: { id?: string; _id?: string; documentId: string }[] };
  const invite = data.find(i => i.documentId === sessionId);
  return invite ? (invite.id ?? invite._id)! : null;
}

test.describe('Share a chat (/share/$id)', () => {
  let cleanup: { request: APIRequestContext; owner: User; sessionId: string } | undefined;

  /** A fresh owner (trust-approved, so the outbound gate lets them share), their chat, and a guest.
   *  `label` must differ per test: parallel tests share the run id. */
  async function seed(request: APIRequestContext, label: string) {
    const owner = await apiCreateThrowawayUser(request, `${label}own`, { apiKeyTrustApproved: true });
    const guest = await apiCreateThrowawayUser(request, `${label}gst`);
    const chatName = `E2E Share ${label} ${runId()}`;
    const sessionId = await apiCreateSession(request, owner.accessToken, chatName);
    cleanup = { request, owner, sessionId };
    return { owner, guest, chatName, sessionId };
  }

  test.afterEach(async () => {
    if (!cleanup) return;
    const { request, owner, sessionId } = cleanup;
    cleanup = undefined;
    await apiDeleteSession(request, owner.accessToken, sessionId).catch(() => {});
  });

  test('the owner shares by link; the owner cannot accept it, a second user accepts and lands in the chat', async ({
    page,
    browser,
    baseURL,
    request,
    loginAsUser,
    basePage,
  }) => {
    // Two users, two browsers and a share round trip: longer than the default timeout on a slow stage.
    test.slow();
    const { owner, guest, chatName, sessionId } = await seed(request, 'link');

    await loginAsUser(owner);
    await basePage.dismissModals();
    await openShareModal(page, chatName);
    const sharePath = await generateShareLink(page);

    await test.step('the owner opening their own link is told they cannot accept it', async () => {
      await page.goto(sharePath);
      const card = page.getByTestId('share-invite-card');
      await expect(card).toContainText('This is your own share link for', { timeout: TIMEOUTS.NAVIGATION });
      await expect(card).toContainText(chatName);
      await expect(page.getByTestId('share-copy-link-btn')).toBeVisible();
      await expect(page.getByTestId('share-own-home-btn')).toBeVisible();
      await expect(page.getByTestId('share-accept-btn')).toHaveCount(0);
      await expect(page.getByTestId('share-decline-btn')).toHaveCount(0);
    });

    const guestSide = await openPageAs(browser, baseURL, guest);
    try {
      const guestPage = guestSide.page;
      await test.step('a second user opens the link and sees the invite', async () => {
        await guestPage.goto(sharePath);
        const card = guestPage.getByTestId('share-invite-card');
        await expect(card).toContainText('invited you to a session', { timeout: TIMEOUTS.NAVIGATION });
        await expect(card).toContainText(chatName);
        await expect(card).toContainText(guest.email);
      });

      await test.step('accepting opens the chat, which is now in their chat list', async () => {
        await guestPage.getByTestId('share-accept-btn').click();
        await expect(guestPage).toHaveURL(new RegExp(sessionId), { timeout: TIMEOUTS.NAVIGATION });
        await new BasePage(guestPage).dismissModals();
        await expect(new NotebookPage(guestPage).sessionRow(chatName)).toBeVisible({ timeout: TIMEOUTS.NAVIGATION });
      });
    } finally {
      await guestSide.close();
    }
  });

  test('a signed-out visitor is sent to sign in, then back to the invite', async ({
    page,
    browser,
    baseURL,
    request,
    loginAsUser,
    basePage,
  }) => {
    const { owner, guest, chatName } = await seed(request, 'signout');

    await loginAsUser(owner);
    await basePage.dismissModals();
    await openShareModal(page, chatName);
    const sharePath = await generateShareLink(page);

    const context = await browser.newContext({ baseURL, storageState: NO_SESSION });
    try {
      await installWafBypass(context);
      const visitor = await context.newPage();
      await bypassTurnstile(visitor);

      await visitor.goto(sharePath);
      await visitor.waitForURL(url => url.pathname === '/login', { timeout: TIMEOUTS.NAVIGATION });
      expect(new URL(visitor.url()).searchParams.get('redirectTo')).toBe(sharePath);

      await signInThroughForm(visitor, new LoginPage(visitor), request, guest.email, { openLogin: false });
      await expect(visitor).toHaveURL(new RegExp(`${sharePath}$`), { timeout: TIMEOUTS.NAVIGATION });
      const card = visitor.getByTestId('share-invite-card');
      await expect(card).toContainText(chatName, { timeout: TIMEOUTS.NAVIGATION });
      await expect(visitor.getByTestId('share-accept-btn')).toBeVisible();
    } finally {
      await context.close();
    }
  });

  test('a link the owner turned off shows the revoked screen', async ({
    page,
    browser,
    baseURL,
    request,
    loginAsUser,
    basePage,
  }) => {
    const { owner, guest, chatName } = await seed(request, 'revoke');

    await loginAsUser(owner);
    await basePage.dismissModals();
    await openShareModal(page, chatName);
    const sharePath = await generateShareLink(page);

    await page.getByTestId('share-modal-turn-off-links-button').click();
    await expect(page.getByTestId('confirmation-modal')).toContainText('Turn off share links');
    await page.getByTestId('confirmation-modal-confirm-btn').click();
    await basePage.waitForToast('no longer work');

    const guestSide = await openPageAs(browser, baseURL, guest);
    try {
      const guestPage = guestSide.page;
      await guestPage.goto(sharePath);
      const revoked = guestPage.getByTestId('share-revoked-modal');
      await expect(revoked).toContainText('This invite was revoked', { timeout: TIMEOUTS.NAVIGATION });
      await expect(guestPage.getByTestId('share-invite-card')).toHaveCount(0);
      await expect(guestPage.getByTestId('share-accept-btn')).toHaveCount(0);
    } finally {
      await guestSide.close();
    }
  });

  test('sharing by username reaches the named user, who declines it', async ({
    page,
    browser,
    baseURL,
    request,
    loginAsUser,
    basePage,
  }) => {
    // Two users, two browsers and a share round trip: longer than the default timeout on a slow stage.
    test.slow();
    const { owner, guest, chatName, sessionId } = await seed(request, 'user');

    await test.step('the owner shares the chat with the guest by username', async () => {
      await loginAsUser(owner);
      await basePage.dismissModals();
      await openShareModal(page, chatName);
      await page.getByRole('tab', { name: /By Users/ }).click();
      await page.getByTestId('share-modal-recipients-input').fill(guest.username);
      await page.getByTestId('share-modal-recipients-input').press('Enter');
      await page.getByTestId('share-modal-submit-button').click();
      await basePage.waitForToast('to 1 recipient');
    });

    const guestSide = await openPageAs(browser, baseURL, guest);
    try {
      const guestPage = guestSide.page;
      const inviteId = await pendingInviteFor(request, guest, sessionId);
      expect(inviteId, 'the guest has a pending invite for the chat').toBeTruthy();

      await test.step('the invite is in the guest inbox', async () => {
        await guestPage.goto('/');
        await new BasePage(guestPage).dismissModals();
        await guestPage.getByTestId('sidenav-header-inbox-btn').click();
        await guestPage.getByTestId('inbox-tab-invites').click();
        await expect(guestPage.getByRole('button', { name: `Accept invitation to ${chatName}` })).toBeVisible({
          timeout: TIMEOUTS.ACTION,
        });
        await guestPage.keyboard.press('Escape');
      });

      await test.step('declining on /share/<id> leaves the chat out of their list', async () => {
        await guestPage.goto(`/share/${inviteId}`);
        const card = guestPage.getByTestId('share-invite-card');
        await expect(card).toContainText(chatName, { timeout: TIMEOUTS.NAVIGATION });
        await guestPage.getByTestId('share-decline-btn').click();
        await expect(guestPage).not.toHaveURL(/\/share\//, { timeout: TIMEOUTS.NAVIGATION });
        // The inbox list is cached server-side for a minute, so read the invite itself: once declined,
        // the guest is no longer a recipient and it is not found for them.
        const invite = await request.get(`${API_URL}/api/invites/${inviteId}`, {
          headers: { Authorization: `Bearer ${guest.accessToken}` },
        });
        expect(invite.status(), 'the declined invite is gone for the guest').toBe(404);

        const session = await request.get(`${API_URL}/api/sessions/${sessionId}`, {
          headers: { Authorization: `Bearer ${guest.accessToken}` },
        });
        expect(session.ok(), 'the guest cannot open the declined chat').toBeFalsy();

        await guestPage.goto('/');
        await new BasePage(guestPage).dismissModals();
        await expect(guestPage.getByTestId('sidenav-header-inbox-btn')).toBeVisible({ timeout: TIMEOUTS.NAVIGATION });
        await expect(new NotebookPage(guestPage).sessionRow(chatName)).toHaveCount(0);
      });
    } finally {
      await guestSide.close();
    }
  });
});
