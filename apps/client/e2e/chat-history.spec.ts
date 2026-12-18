import { expect, type APIRequestContext } from '@playwright/test';
import { test } from './fixtures';
import { TIMEOUTS } from './constants';
import prompts from './fixtures/prompts.json';
import {
  apiAddSessionMessage,
  apiCreateProject,
  apiCreateSession,
  apiCreateThrowawayUser,
  apiDeleteProject,
  apiDeleteSession,
} from './helpers/api';

/**
 * The sidenav's chat history list: ordering, reopening and switching chats, filters, bulk delete.
 * Rename, single delete (notebook.spec.ts "Notebook CRUD"), search (search.spec.ts) and deep-link
 * reload (notebook.spec.ts "Router resilience") are covered elsewhere.
 *
 * Each test signs in as its own throwaway user so its sidenav holds only the chats it seeds, and
 * chats are seeded through the API with stored turns, so only the "new chat" test calls a model.
 */

type Seeded = {
  request: APIRequestContext;
  user: { accessToken: string; userId: string };
  sessionIds: string[];
  projectIds: string[];
};

const runId = () => `${Date.now().toString().slice(-6)}${Math.floor(Math.random() * 100)}`;

async function seedChat(seed: Seeded, name: string, turn?: { prompt: string; reply: string }) {
  const id = await apiCreateSession(seed.request, seed.user.accessToken, name);
  seed.sessionIds.push(id);
  if (turn) await apiAddSessionMessage(seed.request, seed.user.accessToken, id, turn);
  return id;
}

test.describe('Chat history list', () => {
  let current: Seeded | undefined;

  /** A fresh user for this test. `label` must differ per test: parallel tests share the run id. */
  async function newUser(request: APIRequestContext, label: string): Promise<Seeded> {
    const user = await apiCreateThrowawayUser(request, label);
    current = { request, user, sessionIds: [], projectIds: [] };
    return current;
  }

  test.afterEach(async () => {
    if (!current) return;
    const { request, user, sessionIds, projectIds } = current;
    current = undefined;
    await Promise.all([
      ...sessionIds.map(id => apiDeleteSession(request, user.accessToken, id).catch(() => {})),
      ...projectIds.map(id => apiDeleteProject(request, user.accessToken, id).catch(() => {})),
    ]);
  });

  test('a new chat shows up at the top of the list after its first reply', async ({
    page,
    request,
    loginAsUser,
    basePage,
    navigationPage,
    chatPage,
    modelSelector,
    notebookPage,
  }) => {
    test.slow();
    const s = await newUser(request, 'histnew');
    const older = `E2E History Older ${runId()}`;
    await seedChat(s, older, { prompt: 'Seeded older prompt', reply: 'Seeded older reply' });

    await loginAsUser(s.user);
    await basePage.dismissModals();
    await expect(notebookPage.sessionRow(older)).toBeVisible({ timeout: TIMEOUTS.NAVIGATION });
    await expect(notebookPage.sessionRows).toHaveCount(1);

    await test.step('send the first prompt of a new chat', async () => {
      await navigationPage.navigateToNewChat();
      // A cheap model that PR previews also offer: they carry no OpenAI key.
      await modelSelector.selectTextModel('Claude Haiku 4.5', { disableSmartTools: true });
      await chatPage.sendMessageAndWaitForResponse(prompts.capital.prompt);
      await expect(page).toHaveURL(/\/notebooks\/[^/?#]+/, { timeout: TIMEOUTS.ACTION });
    });

    const newChatUrl = new URL(page.url()).pathname;
    s.sessionIds.push(newChatUrl.split('/').pop()!);

    await test.step('the new chat is the first row, above the older one', async () => {
      await expect(notebookPage.sessionRows).toHaveCount(2, { timeout: TIMEOUTS.NAVIGATION });
      await expect(notebookPage.sessionRows.nth(1)).toContainText(older);
      await expect(notebookPage.sessionRows.first()).not.toContainText(older);
    });

    await test.step('the first row opens the new chat', async () => {
      await notebookPage.openSession(older);
      await expect(page).not.toHaveURL(new RegExp(`${newChatUrl}$`));
      await notebookPage.sessionRows.first().click();
      await expect(page).toHaveURL(new RegExp(`${newChatUrl}$`));
    });
  });

  test('reopening and switching chats shows each chat its own messages', async ({
    page,
    request,
    loginAsUser,
    basePage,
    notebookPage,
  }) => {
    const s = await newUser(request, 'histswitch');
    const id = runId();
    const first = { name: `E2E History First ${id}`, prompt: `Which tree is ${id}?`, reply: `Oak ${id}` };
    const second = { name: `E2E History Second ${id}`, prompt: `Which river is ${id}?`, reply: `Nile ${id}` };
    const firstId = await seedChat(s, first.name, first);
    const secondId = await seedChat(s, second.name, second);

    await loginAsUser(s.user);
    await basePage.dismissModals();

    await test.step('the more recent chat is listed first', async () => {
      await expect(notebookPage.sessionRows).toHaveCount(2, { timeout: TIMEOUTS.NAVIGATION });
      await expect(notebookPage.sessionRows.first()).toContainText(second.name);
      await expect(notebookPage.sessionRows.nth(1)).toContainText(first.name);
    });

    await test.step('reopen the older chat from the list', async () => {
      await notebookPage.openSession(first.name);
      await expect(page).toHaveURL(new RegExp(`/notebooks/${firstId}`));
      await notebookPage.expectChatShows(first.prompt, first.reply);
      await expect(notebookPage.chatMessages).not.toContainText(second.prompt);
    });

    await test.step('switch to the other chat', async () => {
      await notebookPage.openSession(second.name);
      await expect(page).toHaveURL(new RegExp(`/notebooks/${secondId}`));
      await notebookPage.expectChatShows(second.prompt, second.reply);
      await expect(notebookPage.chatMessages).not.toContainText(first.prompt);
    });

    await test.step('and back again', async () => {
      await notebookPage.openSession(first.name);
      await expect(page).toHaveURL(new RegExp(`/notebooks/${firstId}`));
      await notebookPage.expectChatShows(first.prompt, first.reply);
      await expect(notebookPage.chatMessages).not.toContainText(second.prompt);
    });
  });

  test('sidenav filters narrow the list', async ({ request, loginAsUser, basePage, notebookPage }) => {
    const s = await newUser(request, 'histfilter');
    const id = runId();
    const chatA = `E2E History Filter A ${id}`;
    const chatB = `E2E History Filter B ${id}`;
    const project = `E2E History Project ${id}`;
    await seedChat(s, chatA, { prompt: 'Filter prompt A', reply: 'Filter reply A' });
    await seedChat(s, chatB, { prompt: 'Filter prompt B', reply: 'Filter reply B' });
    s.projectIds.push(await apiCreateProject(request, s.user.accessToken, project));

    await loginAsUser(s.user);
    await basePage.dismissModals();
    await expect(notebookPage.sessionRows).toHaveCount(2, { timeout: TIMEOUTS.NAVIGATION });
    await expect(notebookPage.projectRows.filter({ hasText: project })).toBeVisible();

    await notebookPage.openFilters();

    await test.step('Notebooks hides the project', async () => {
      await notebookPage.pickFilter('notebooks');
      await expect(notebookPage.projectRows).toHaveCount(0);
      await expect(notebookPage.sessionRows).toHaveCount(2);
    });

    await test.step('Projects hides the chats', async () => {
      await notebookPage.pickFilter('projects');
      await expect(notebookPage.sessionRows).toHaveCount(0);
      await expect(notebookPage.projectRows.filter({ hasText: project })).toBeVisible();
    });

    await test.step('Content: Images hides chats without images', async () => {
      await notebookPage.pickFilter('all');
      await notebookPage.pickFilter('content-images');
      await expect(notebookPage.sessionRows).toHaveCount(0, { timeout: TIMEOUTS.NAVIGATION });
      // Narrowing to a kind of notebook drops project rows too (sidenavFilters.narrowsToNotebooks).
      await expect(notebookPage.projectRows).toHaveCount(0);
    });

    await test.step('Content: Chats brings them back', async () => {
      await notebookPage.pickFilter('content-chats');
      await expect(notebookPage.sessionRows).toHaveCount(2, { timeout: TIMEOUTS.NAVIGATION });
      await expect(notebookPage.sessionRow(chatA)).toBeVisible();
      await expect(notebookPage.sessionRow(chatB)).toBeVisible();
    });

    await test.step('Show All restores the full list', async () => {
      await notebookPage.pickFilter('content-all');
      await notebookPage.closeFilters();
      await expect(notebookPage.sessionRows).toHaveCount(2);
      await expect(notebookPage.projectRows.filter({ hasText: project })).toBeVisible();
    });
  });

  test('bulk select and bulk delete several chats', async ({ page, request, loginAsUser, basePage, notebookPage }) => {
    const s = await newUser(request, 'histbulk');
    const id = runId();
    const names = ['One', 'Two', 'Three', 'Keep'].map(n => `E2E History Bulk ${n} ${id}`);
    for (const name of names) await seedChat(s, name);
    const [one, two, three, keep] = names;

    await loginAsUser(s.user);
    await basePage.dismissModals();
    await expect(notebookPage.sessionRows).toHaveCount(4, { timeout: TIMEOUTS.NAVIGATION });

    await notebookPage.openBulkActions();
    await notebookPage.expectBulkSelectedCount(0);

    await test.step('select all, then clear it', async () => {
      await notebookPage.toggleBulkSelectAll();
      await notebookPage.expectBulkSelectedCount(4);
      await notebookPage.toggleBulkSelectAll();
      await notebookPage.expectBulkSelectedCount(0);
    });

    await test.step('select three chats one by one', async () => {
      for (const name of [one, two, three]) await notebookPage.toggleBulkRow(name);
      await notebookPage.expectBulkSelectedCount(3);
    });

    await test.step('delete the selection', async () => {
      await notebookPage.bulkDeleteSelected();
      await expect(notebookPage.sessionRows).toHaveCount(1, { timeout: TIMEOUTS.NAVIGATION });
      await expect(notebookPage.sessionRow(keep)).toBeVisible();
    });

    await test.step('the deleted chats are still gone after a reload', async () => {
      // A wrapped goto, not page.reload(): only the fixture's goto re-seeds the memory-only token.
      await page.goto('/');
      await basePage.dismissModals();
      await expect(notebookPage.sessionRow(keep)).toBeVisible({ timeout: TIMEOUTS.NAVIGATION });
      await expect(notebookPage.sessionRows).toHaveCount(1);
      for (const name of [one, two, three]) await expect(notebookPage.sessionRow(name)).toHaveCount(0);
    });
  });
});
