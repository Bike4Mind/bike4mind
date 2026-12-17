import { test, expect } from './fixtures';
import { TIMEOUTS } from './constants';
import { apiCreateDataLake, apiDeleteDataLake, apiEnableDataLakes } from './helpers/api';
import { getTestUsers } from './helpers/test-users';

const RUN = Date.now().toString().slice(-6);
const created: string[] = [];

test.beforeAll(async ({ request }) => {
  // The admin project can run before the data-lake setup that normally flips this.
  await apiEnableDataLakes(request, getTestUsers().admin.accessToken);
});

test.afterAll(async ({ request }) => {
  test.setTimeout(4 * TIMEOUTS.TEST);
  const { admin } = getTestUsers();
  await Promise.all(created.map(id => apiDeleteDataLake(request, admin.accessToken, id).catch(() => {})));
});

const platformId = (s: string) => `lake-settings-platform-${s}`;

test.describe('Data Lake - platform lake settings (admin)', () => {
  test('an admin transfers a personal lake to the platform, then releases it', async ({ request, dataLakePage }) => {
    const { admin } = getTestUsers();
    const lake = await apiCreateDataLake(request, admin.accessToken, {
      name: `E2E Platform ${RUN}`,
      fileTagPrefix: `e2eplat${RUN}:`,
    });
    created.push(lake.id);

    await dataLakePage.openLakeInManager(lake.id);
    await dataLakePage.openSettings(lake.id);
    const modal = dataLakePage.settingsModal;

    // A personal lake offers the transfer and none of the platform-lake controls.
    await expect(modal.getByTestId(platformId('release-btn'))).toBeHidden();
    await modal.getByTestId(platformId('transfer-btn')).click();
    await expect(dataLakePage.page.getByTestId(platformId('transfer-dialog'))).toContainText('become a curator');
    await dataLakePage.page.getByTestId(platformId('transfer-confirm-btn')).click();

    // Now a platform lake: Private, with the release control and no transfer.
    await expect(modal.getByTestId(platformId('release-state'))).toHaveText('Private', {
      timeout: TIMEOUTS.VISIBLE,
    });
    await expect(modal.getByTestId(platformId('transfer-btn'))).toBeHidden();

    await modal.getByTestId(platformId('release-btn')).click();
    await dataLakePage.page.getByTestId(platformId('release-confirm-btn')).click();
    await expect(modal.getByTestId(platformId('release-state'))).toContainText('Released on', {
      timeout: TIMEOUTS.VISIBLE,
    });
    await expect(modal.getByTestId(platformId('pullback-btn'))).toBeVisible();
  });
});
