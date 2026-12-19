import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { EmailCategory } from '@bike4mind/common';
import { EmailPreferencesDialog } from './EmailPreferencesDialog';
import { ProfileTestWrapper, buildProfile } from '../profileTestUtils';

const USER_ID = 'test-user-1';
const ENDPOINT = `/api/admin/users/${USER_ID}/email-preferences`;

const mocks = vi.hoisted(() => ({ apiPost: vi.fn(), usePrefs: vi.fn() }));
vi.mock('@client/app/contexts/ApiContext', () => ({ api: { post: mocks.apiPost } }));
vi.mock('@client/app/hooks/data/adminUserEmailPreferences', () => ({
  useAdminUserEmailPreferences: mocks.usePrefs,
  adminUserEmailPreferencesKey: (id: string) => ['admin', 'users', id, 'email-preferences'],
}));
vi.mock('sonner', () => ({ toast: { error: vi.fn() } }));

const ID = 'email-preferences-dialog';
const renderDialog = () => {
  const onClose = vi.fn();
  render(<EmailPreferencesDialog user={buildProfile()} onClose={onClose} />, { wrapper: ProfileTestWrapper });
  return { onClose };
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.apiPost.mockResolvedValue({ data: {} });
  mocks.usePrefs.mockReturnValue({
    data: {
      email: 'ada@example.com',
      globalUnsubscribe: true,
      unsubscribedCategories: [EmailCategory.NEWSLETTER, EmailCategory.MARKETING],
    },
  });
});

describe('EmailPreferencesDialog', () => {
  it('posts the checked selection and undoes it with the inverse', async () => {
    const { onClose } = renderDialog();
    fireEvent.click(screen.getByTestId(`${ID}-${EmailCategory.MARKETING}-checkbox`));
    fireEvent.click(screen.getByTestId(`${ID}-reason-input-preset-0`));
    fireEvent.click(screen.getByTestId(`${ID}-confirm-btn`));

    await waitFor(() =>
      expect(mocks.apiPost).toHaveBeenCalledWith(ENDPOINT, {
        action: 'resubscribe',
        categories: [EmailCategory.NEWSLETTER],
        global: true,
        reason: 'User asked support to get emails again',
      })
    );
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    fireEvent.click(await screen.findByTestId('undo-toast-undo-btn'));
    await waitFor(() =>
      expect(mocks.apiPost).toHaveBeenLastCalledWith(ENDPOINT, {
        action: 'unsubscribe',
        categories: [EmailCategory.NEWSLETTER],
        global: true,
        reason: 'Undo: User asked support to get emails again',
      })
    );
  });

  it('blocks confirming when everything is unchecked', () => {
    renderDialog();
    fireEvent.click(screen.getByTestId(`${ID}-global-checkbox`));
    fireEvent.click(screen.getByTestId(`${ID}-${EmailCategory.NEWSLETTER}-checkbox`));
    fireEvent.click(screen.getByTestId(`${ID}-${EmailCategory.MARKETING}-checkbox`));
    fireEvent.click(screen.getByTestId(`${ID}-reason-input-preset-0`));
    expect(screen.getByTestId(`${ID}-confirm-btn`)).toBeDisabled();
  });
});
