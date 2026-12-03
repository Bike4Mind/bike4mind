import { expect, type Page } from '@playwright/test';
import { settingsMap } from '@bike4mind/common';
import { test } from './waf-test';
import { apiGetAdminSettings, apiUpdateAdminSetting } from './helpers/api';
import { isSharedRealEnv } from './helpers/env';
import { getTestUsers } from './helpers/test-users';
import { BasePage } from './pages/BasePage';

// Walks the Deep Research tutorial. The run is a recorded reply, so no job starts and no credits are spent.
const MODULE_ID = 'deep-research';
const PHONE = { width: 390, height: 844 };
const FLAGS = ['EnableCoreTutorials', 'EnableDeepResearch'] as const;
// A settings write clears only the process that took it; the others keep the old value for one TTL
// of the shared cache in b4m-core/utils/src/settings.ts. Same wait as tutorial-basics.spec.ts.
const SETTINGS_CACHE_TTL_MS = 5 * 60_000;
const CACHE_MARGIN_MS = 5_000;

test.describe.configure({ mode: 'serial' });

test.describe('deep research tutorial', () => {
  // The switches are global: never flip them on a shared environment.
  test.skip(isSharedRealEnv(), 'toggles the global EnableCoreTutorials and EnableDeepResearch settings');
  test.setTimeout(240_000);

  const prior = new Map<string, unknown>();
  let flipped = false;

  test.beforeAll(async ({ request }) => {
    const adminToken = getTestUsers().admin.accessToken;
    const settings = await apiGetAdminSettings(request, adminToken);
    let allOn = true;
    flipped = true;
    for (const flag of FLAGS) {
      // An unset setting is absent from the fetch, not false, so restoring it as false would leave a
      // flag that ships on (EnableDeepResearch) switched off here. Same idiom as free-tier-limits.spec.ts.
      prior.set(flag, settings.has(flag) ? settings.get(flag) : settingsMap[flag].defaultValue);
      if (settings.get(flag) !== true) allOn = false;
      await apiUpdateAdminSetting(request, adminToken, flag, true);
    }
    if (allOn) return;
    test.setTimeout(SETTINGS_CACHE_TTL_MS + CACHE_MARGIN_MS + 30_000);
    await new Promise(resolve => setTimeout(resolve, SETTINGS_CACHE_TTL_MS + CACHE_MARGIN_MS));
  });

  test.afterAll(async ({ request }) => {
    if (!flipped) return;
    const adminToken = getTestUsers().admin.accessToken;
    for (const [flag, value] of prior) await apiUpdateAdminSetting(request, adminToken, flag, value);
  });

  const card = (page: Page) => page.getByTestId('tutorial-coach-card');

  // The cookie banner sits over the composer's Send button at both widths.
  const settle = async (page: Page) => {
    await new BasePage(page).dismissModals();
    const decline = page.getByRole('button', { name: 'Decline' });
    if (
      await decline.waitFor({ timeout: 5_000 }).then(
        () => true,
        () => false
      )
    )
      await decline.click();
  };

  const expectStep = async (page: Page, label: string, title: string) => {
    await expect(card(page)).toContainText(label);
    await expect(card(page)).toContainText(title);
  };

  const openPicker = async (page: Page, phone: boolean) => {
    if (phone) await page.getByTestId('notebook-header-menu-btn').click();
    await page.getByTestId('profile-menu-card').click();
    await page.getByTestId('profile-menu-tutorials').click();
    await expect(page.getByTestId('tutorial-picker')).toBeVisible();
  };

  // Phones have no Tools button in the composer row: the + menu's Tools row opens the panel as a modal.
  const openToolsPanel = async (page: Page, phone: boolean) => {
    if (phone) {
      await page.getByTestId('attach-files-btn').click();
      await page.getByTestId('attach-menu-tools-btn').click();
    } else {
      await page.getByTestId('session-tools-dropdown-toggle').click();
    }
  };

  // The coach card steps aside while the panel is open. Ask what is on top at the row's centre instead of
  // checking the card's visibility, so any other overlay over the rows fails this too.
  const expectRowUncovered = async (page: Page) => {
    const row = page.getByTestId('tool-row-deep_research');
    await row.scrollIntoViewIfNeeded();
    await expect
      .poll(() =>
        row.evaluate(el => {
          const box = el.getBoundingClientRect();
          const target = el.closest('[data-tool-disabled]') ?? el;
          const top = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
          return top !== null && target.contains(top);
        })
      )
      .toBe(true);
  };

  // The step lets Next through when the panel would refuse the toggle (no provider key). A gated row is only dimmed
  // by a data-tool-disabled wrapper with pointer events off, and its switch still reports enabled, so check the
  // wrapper rather than isEnabled(), or the click waits for an element that never takes a pointer event.
  const turnOnDeepResearch = async (page: Page, phone = false) => {
    await openToolsPanel(page, phone);
    const toggle = page.getByTestId('tool-row-deep_research').getByRole('switch');
    await expect(toggle).toBeVisible();
    if (phone) await expectRowUncovered(page);
    const gated = page.locator('[data-tool-disabled="true"] [data-testid="tool-row-deep_research"]');
    if ((await gated.count()) === 0) await toggle.click();
    await page.keyboard.press('Escape');
  };

  test('walks every step from the picker', async ({ page }) => {
    await page.goto('/new');
    await settle(page);
    await openPicker(page, false);
    await page.getByTestId(`tutorial-picker-start-${MODULE_ID}`).click();

    await expectStep(page, 'Step 1 of 3', 'Turn on Deep Research');
    await turnOnDeepResearch(page);
    await page.getByTestId('tutorial-step-next').click();

    await expectStep(page, 'Step 2 of 3', 'Ask a big question');
    await expect(page.getByTestId('session-bottom-container')).toContainText('solar and wind');
    await page.getByTestId('send-message-btn').click();
    await expect(page.getByTestId('deep-research-panel')).toBeVisible();

    await expectStep(page, 'Step 3 of 3', 'Follow the research');
    await page.getByTestId('tutorial-step-next').click();

    // The closing bridge is not a counted step, so it carries no "Step N of M" label.
    await expect(card(page)).toContainText('Use it for questions with many sides');
    await page.getByTestId('tutorial-step-next').click();
    await expect(card(page)).toBeHidden();

    await openPicker(page, false);
    await expect(page.getByTestId(`tutorial-picker-status-${MODULE_ID}`)).toContainText(/finished/i);
  });

  test('replays at phone width, turning it on from the + menu and resuming after leaving', async ({ page }) => {
    await page.setViewportSize(PHONE);
    await page.goto('/new');
    await settle(page);
    await openPicker(page, true);
    await page.getByTestId(`tutorial-picker-start-${MODULE_ID}`).click();

    await expectStep(page, 'Step 1 of 3', 'Turn on Deep Research');
    await turnOnDeepResearch(page, true);
    // Closing the panel brings the card back with Next available.
    await expect(card(page)).toBeVisible();
    await expect(page.getByTestId('tutorial-step-next')).toBeEnabled();
    await page.getByTestId('tutorial-step-next').click();
    await expectStep(page, 'Step 2 of 3', 'Ask a big question');
    await page.getByTestId('tutorial-coach-leave').click();
    await expect(card(page)).toBeHidden();
    await page.reload();
    await settle(page);
    // A walk the user left stays left until they resume it.
    await expect(card(page)).toBeHidden();

    await openPicker(page, true);
    await expect(page.getByTestId(`tutorial-picker-status-${MODULE_ID}`)).toContainText(/in progress/i);
    await page.getByTestId(`tutorial-picker-resume-${MODULE_ID}`).click();

    await expectStep(page, 'Step 2 of 3', 'Ask a big question');
    await page.getByTestId('tutorial-coach-skip').click();
    await expect(page.getByTestId('deep-research-panel')).toBeVisible();
    await expectStep(page, 'Step 3 of 3', 'Follow the research');
    await page.getByTestId('tutorial-coach-skip').click();

    // The closing bridge is not a counted step, so it carries no "Step N of M" label.
    await expect(card(page)).toContainText('Use it for questions with many sides');
    await page.getByTestId('tutorial-step-next').click();
    await expect(card(page)).toBeHidden();
  });
});
