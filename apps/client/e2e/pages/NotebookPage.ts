import { expect } from '@playwright/test';
import { TIMEOUTS } from '../constants';
import { BasePage } from './BasePage';

export class NotebookPage extends BasePage {
  async selectFirstSession() {
    await this.page.getByTestId('sidenav-item-session-btn').first().click();
  }

  async openSessionMenu() {
    const sessionItem = this.page.getByTestId('sidenav-item-session-btn').first();
    await sessionItem.hover();
    // Multiple menu buttons exist (header + each sidebar item); only the selected/hovered one is visible
    const menuButton = this.page.locator('[data-testid="sidenav-item-menu-btn"]:visible');
    await menuButton.first().click();
  }

  async renameSession(name: string) {
    await this.openSessionMenu();
    // Rename sits in a submenu: its row opens the panel holding "Edit name".
    await this.page.locator('[data-testid="sidenav-item-menuitem-rename-trigger"]:visible').first().click();
    await this.page.getByTestId('sidenav-item-menuitem-rename').first().click();
    const renameContainer = this.page.getByTestId('sidenav-item-rename-input');
    const input = renameContainer.getByRole('textbox');
    await input.clear();
    await input.fill(name);
    await input.press('Enter');
  }

  async deleteSession() {
    await this.openSessionMenu();
    await this.page.getByTestId('sidenav-item-menuitem-delete').first().click();
    const modal = this.page.getByTestId('confirm-delete-modal');
    await modal.getByTestId('confirm-modal-confirm-btn').click();
    await this.waitForToast('Successfully deleted session');
  }

  async openSessionInfo() {
    await this.openSessionMenu();
    await this.page.getByTestId('sidenav-item-menuitem-viewinfo').first().click();
  }

  async addTag(tagName: string) {
    await this.page.getByTestId('session-metadata-tag-input').first().getByRole('textbox').fill(tagName);
    await this.page.getByTestId('session-metadata-tag-add-btn').first().click();
    await expect(this.page.getByTestId('session-metadata-tag').filter({ hasText: tagName })).toBeVisible({
      timeout: TIMEOUTS.VISIBLE,
    });
  }

  async closeSessionInfo() {
    await this.page.getByTestId('session-metadata-close-btn').first().click();
  }

  // --- Chat history list (sidenav) ---

  /** Every notebook row in the sidenav, top to bottom. */
  readonly sessionRows = this.page.getByTestId('sidenav-item-session-btn');
  readonly projectRows = this.page.getByTestId('sidenav-project-item');
  readonly bulkActionsPanel = this.page.getByTestId('sidenav-bulk-actions-panel');

  sessionRow(name: string) {
    return this.sessionRows.filter({ hasText: name });
  }

  async openSession(name: string) {
    await this.sessionRow(name).click();
  }

  /** The open chat's turns: MessageContent wrappers (`message-<id>`) that hold a reply. */
  get chatMessages() {
    return this.page
      .locator('[data-testid^="message-"]')
      .filter({ has: this.page.getByTestId('ai-response-root-container') });
  }

  /** Asserts the open chat holds exactly one turn, with this prompt and reply. */
  async expectChatShows(prompt: string, reply: string) {
    await expect(this.chatMessages).toHaveCount(1, { timeout: TIMEOUTS.NAVIGATION });
    await expect(this.chatMessages).toContainText(prompt);
    await expect(this.chatMessages.getByTestId('ai-response-body')).toContainText(reply);
  }

  async openFilters() {
    await this.page.getByTestId('sidenav-filters-btn').click();
    await expect(this.page.getByTestId('sidenav-filters-panel')).toBeVisible();
  }

  /**
   * Picks one row of the open Filters panel by its test id suffix, e.g. `notebooks`, `projects`,
   * `content-images`, `content-all`. The panel stays open, so several can be picked in a row.
   */
  async pickFilter(option: string) {
    const row = this.page.getByTestId(`sidenav-filter-${option}`);
    await row.click();
    await expect(row.getByRole('radio')).toBeChecked();
  }

  async closeFilters() {
    await this.page.keyboard.press('Escape');
    await expect(this.page.getByTestId('sidenav-filters-panel')).toBeHidden();
  }

  /** Opens Filters > Notebooks bulk actions, which puts the rows in select mode. */
  async openBulkActions() {
    await this.openFilters();
    await this.page.getByTestId('sidenav-bulk-actions').click();
    await expect(this.bulkActionsPanel).toBeVisible();
  }

  async expectBulkSelectedCount(count: number) {
    await expect(this.bulkActionsPanel).toContainText(`${count} selected`);
  }

  async toggleBulkSelectAll() {
    await this.page.getByTestId('sidenav-bulk-select-all').click();
  }

  /** In select mode a row click toggles its checkbox instead of opening the chat. */
  async toggleBulkRow(name: string) {
    await this.sessionRow(name).click();
  }

  async bulkDeleteSelected() {
    await this.page.getByTestId('sidenav-bulk-delete').click();
    const modal = this.page.getByTestId('confirm-bulk-delete-modal');
    await modal.getByTestId('confirm-modal-confirm-btn').click();
    await expect(modal).toBeHidden({ timeout: TIMEOUTS.NAVIGATION });
  }
}
