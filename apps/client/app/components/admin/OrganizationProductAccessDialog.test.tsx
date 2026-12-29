import { beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import type { IOrganizationDocument, WithId } from '@bike4mind/common';
import { getThemeConfig } from '@client/app/utils/themes';

const { get, put, toastError } = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn(), toastError: vi.fn() }));
vi.mock('@client/app/contexts/ApiContext', () => ({ api: { get, put } }));
vi.mock('sonner', () => ({ toast: { error: toastError, success: vi.fn(), info: vi.fn() } }));

import { OrganizationProductAccessDialog } from './OrganizationProductAccessDialog';
import { UndoToastProvider } from './shared/UndoToast';

const appTheme = extendTheme({ ...getThemeConfig() });
const organization = { id: 'org-1', name: 'Acme Robotics' } as WithId<IOrganizationDocument>;
const ID = 'org-product-access';
const REASON = 'Partner agreement';

const access = (overrides: Record<string, unknown> = {}) => ({
  data: {
    entitlements: ['alpha:pro', 'retired:pro'],
    grantable: ['alpha:pro', 'beta:pro', 'delta:pro'],
    planEntitlements: ['delta:pro'],
    memberCount: 24,
    ...overrides,
  },
});

const onClose = vi.fn();
const renderDialog = () =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <CssVarsProvider theme={appTheme}>
        <UndoToastProvider>
          <OrganizationProductAccessDialog organization={organization} onClose={onClose} />
        </UndoToastProvider>
      </CssVarsProvider>
    </QueryClientProvider>
  );

const row = (key: string) => screen.getByTestId(`${ID}-row-${key}`);
const checkbox = (key: string) => screen.getByTestId(`${ID}-checkbox-${key}`);
const confirm = () => screen.getByTestId(`${ID}-dialog-confirm-btn`);
const giveReason = () =>
  fireEvent.change(within(screen.getByTestId(`${ID}-dialog`)).getByRole('textbox'), { target: { value: REASON } });
const renderLoaded = async () => {
  renderDialog();
  await screen.findByTestId(`${ID}-list`);
};

beforeEach(() => {
  vi.clearAllMocks();
  get.mockResolvedValue(access());
  put.mockResolvedValue({ data: { entitlements: [] } });
});

describe('OrganizationProductAccessDialog', () => {
  it('shows a loading state, then the products with their notes', async () => {
    renderDialog();
    expect(screen.getByText('Loading product access')).toBeInTheDocument();
    expect(await screen.findByRole('group', { name: 'Products' })).toBeInTheDocument();

    expect(checkbox('alpha:pro')).toBeChecked();
    expect(checkbox('beta:pro')).not.toBeChecked();
    expect(row('delta:pro')).toHaveTextContent("Already included in this organization's plan");
    expect(row('retired:pro')).toHaveTextContent('Not available in this deployment. You can only remove it.');
    expect(screen.getByTestId(`${ID}-dialog-hint`)).toHaveTextContent('Change at least one product.');
    expect(confirm()).toBeDisabled();
  });

  it('notes and previews what will change, and clears both when it is put back', async () => {
    await renderLoaded();
    fireEvent.click(checkbox('beta:pro'));
    fireEvent.click(checkbox('alpha:pro'));

    expect(row('beta:pro')).toHaveTextContent('Will be added');
    expect(row('alpha:pro')).toHaveTextContent('Will be removed');
    const preview = screen.getByTestId(`${ID}-preview`);
    expect(preview).toHaveAttribute('aria-live', 'polite');
    expect(preview).toHaveTextContent('Adding beta:pro for 24 members. Removing alpha:pro for 24 members.');

    fireEvent.click(checkbox('beta:pro'));
    fireEvent.click(checkbox('alpha:pro'));
    expect(preview).toBeEmptyDOMElement();
    expect(screen.getByTestId(`${ID}-dialog-hint`)).toHaveTextContent('Change at least one product.');
  });

  it('counts a single member in the singular', async () => {
    get.mockResolvedValue(access({ memberCount: 1 }));
    await renderLoaded();
    fireEvent.click(checkbox('beta:pro'));
    expect(screen.getByTestId(`${ID}-preview`)).toHaveTextContent('Adding beta:pro for 1 member.');
  });

  it('saves against the snapshot it opened with, then undoes as its own audited write', async () => {
    await renderLoaded();
    fireEvent.click(checkbox('beta:pro'));
    expect(confirm()).toBeDisabled();
    giveReason();
    fireEvent.click(confirm());

    await waitFor(() => expect(onClose).toHaveBeenCalled());
    const before = ['alpha:pro', 'retired:pro'];
    const after = [...before, 'beta:pro'];
    const url = '/api/admin/organizations/org-1/product-access';
    expect(put).toHaveBeenCalledWith(url, { entitlements: after, expectedEntitlements: before, reason: REASON });
    expect(await screen.findByTestId('undo-toast-message')).toHaveTextContent('Product access updated');

    fireEvent.click(screen.getByTestId('undo-toast-undo-btn'));
    await waitFor(() =>
      expect(put).toHaveBeenLastCalledWith(url, {
        entitlements: before,
        expectedEntitlements: after,
        reason: `Undo: ${REASON}`,
      })
    );
  });

  it('offers no undo for removing a product that cannot be granted again', async () => {
    await renderLoaded();
    fireEvent.click(checkbox('retired:pro'));
    giveReason();
    fireEvent.click(confirm());
    expect(await screen.findByTestId('undo-toast-message')).toBeInTheDocument();
    expect(screen.queryByTestId('undo-toast-undo-btn')).not.toBeInTheDocument();
  });

  it('stays open and says why when someone else changed it first', async () => {
    const message = 'Product access changed since you opened this. Reopen it and try again.';
    put.mockRejectedValue(
      Object.assign(new Error('409'), { isAxiosError: true, response: { status: 409, data: { error: message } } })
    );
    await renderLoaded();
    fireEvent.click(checkbox('beta:pro'));
    giveReason();
    fireEvent.click(confirm());

    await waitFor(() => expect(toastError).toHaveBeenCalledWith(message));
    expect(onClose).not.toHaveBeenCalled();
  });

  it('disables the list while saving', async () => {
    put.mockReturnValue(new Promise(() => {}));
    await renderLoaded();
    fireEvent.click(checkbox('beta:pro'));
    giveReason();
    fireEvent.click(confirm());
    await waitFor(() => expect(checkbox('alpha:pro')).toBeDisabled());
  });

  it('offers a retry when the products cannot be loaded', async () => {
    get.mockRejectedValueOnce(new Error('boom'));
    renderDialog();
    expect(await screen.findByText('Product access could not be loaded.')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('admin-error-retry-btn'));
    expect(await screen.findByTestId(`${ID}-list`)).toBeInTheDocument();
  });

  it('says so when the deployment has no products', async () => {
    get.mockResolvedValue(access({ entitlements: [], grantable: [], planEntitlements: [] }));
    renderDialog();
    expect(await screen.findByTestId(`${ID}-empty`)).toHaveTextContent(
      'No products can be granted in this deployment.'
    );
    expect(confirm()).toBeDisabled();
  });
});
