import { expect, type Page } from '@playwright/test';
import { TIMEOUTS } from '../constants';
import { BasePage } from '../pages/BasePage';

/**
 * Deactivates an OAuth client from the admin OAuth clients tab, for afterAll cleanup on a fresh
 * admin page (openPageAs). Like the specs' own openClients, it lets the page hydrate and clears
 * modals first, then waits for the client's row: on a loaded shared stage the list can take
 * longer than a single click timeout to appear.
 */
export async function deactivateOAuthClient(page: Page, clientId: string): Promise<void> {
  await page.goto('/admin?tab=oauth-clients', { waitUntil: 'domcontentloaded' });
  await new BasePage(page).dismissModals();
  await expect(page.getByTestId(`oauth-client-row-${clientId}`)).toBeVisible({ timeout: TIMEOUTS.ACTION });
  const toggle = page.getByTestId(`oauth-client-toggle-${clientId}`);
  if (!(await toggle.isChecked())) return;
  await toggle.click();
  // Deactivate stays disabled until an admin reason is picked.
  await page.getByTestId('oauth-client-deactivate-modal-reason-input-preset-0').click();
  await page.getByTestId('oauth-client-deactivate-confirm-btn').click();
  await expect(toggle).not.toBeChecked();
}
