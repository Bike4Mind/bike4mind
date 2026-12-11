import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import GrantPackagesTab from './GrantPackagesTab';

const { fetchGrantPackages, createGrantPackage, updateGrantPackage, deleteGrantPackage, router } = vi.hoisted(() => ({
  fetchGrantPackages: vi.fn(),
  deleteGrantPackage: vi.fn(),
  createGrantPackage: vi.fn(),
  updateGrantPackage: vi.fn(),
  router: { search: {} as Record<string, unknown>, navigate: vi.fn() },
}));
vi.mock('@tanstack/react-router', () => ({
  useSearch: () => router.search,
  useNavigate: () => router.navigate,
}));
vi.mock('@client/app/utils/grantPackageAPICalls', () => ({
  fetchGrantPackages,
  createGrantPackage,
  updateGrantPackage,
  deleteGrantPackage,
  fetchGrantPackageLinks: async () => ({
    invites: { data: [], truncated: false },
    partnerRules: { data: [], truncated: false },
  }),
  grantPackageLinksQueryKey: (id: string) => ['admin-grant-packages', id, 'links'],
  GRANT_PACKAGES_QUERY_KEY: 'admin-grant-packages',
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const appTheme = extendTheme({ ...getThemeConfig() });

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const tree = () => (
  <QueryClientProvider client={queryClient}>
    <CssVarsProvider theme={appTheme}>
      <GrantPackagesTab />
    </CssVarsProvider>
  </QueryClientProvider>
);
const renderTab = () => render(tree());

const row = {
  id: 'p1',
  name: 'Launch',
  credits: 100,
  totalCap: 1,
  dailyCap: null,
  redeemedTotal: 1,
  redeemedToday: 1,
  capHits: 3,
  active: true,
  createdBy: 'admin-1',
};

const type = (testId: string, value: string) => fireEvent.change(screen.getByTestId(testId), { target: { value } });

describe('GrantPackagesTab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    queryClient.clear();
    router.search = {};
    router.navigate.mockImplementation(
      ({ search }: { search: (prev: Record<string, unknown>) => Record<string, unknown> }) => {
        router.search = search(router.search);
      }
    );
    fetchGrantPackages.mockResolvedValue({
      data: [row],
      meta: { currentPage: 1, totalPages: 1, total: 1 },
      reasonPolicy: { singleGrantCredits: 50_000, dailyTotalCredits: 200_000 },
    });
    createGrantPackage.mockResolvedValue({ ...row, id: 'p2' });
  });

  it('shows usage against caps and the cap-hit count', async () => {
    renderTab();
    expect(await screen.findByTestId('grant-package-cap-hits-p1')).toHaveTextContent('3');
    expect(screen.getByTestId('grant-package-row-p1')).toHaveTextContent('1 / 1');
  });

  it('shows what a package grants, its storage, landing and whether inviters can be assigned it', async () => {
    fetchGrantPackages.mockResolvedValue({
      data: [
        {
          ...row,
          entitlements: ['partner:pro'],
          tags: ['spring-cohort'],
          storageMb: 2048,
          landingPath: '/welcome',
          dailyCap: 5,
          inviterDefaultPendingCap: 25,
        },
        { ...row, id: 'p3', name: 'Plain' },
      ],
      meta: { currentPage: 1, totalPages: 1, total: 2 },
      reasonPolicy: { singleGrantCredits: 50_000, dailyTotalCredits: 200_000 },
    });
    renderTab();
    expect(await screen.findByTestId('grant-package-grants-p1-entitlement-partner:pro')).toHaveTextContent(
      'partner:pro'
    );
    expect(screen.getByTestId('grant-package-grants-p1-tag-spring-cohort')).toHaveTextContent('spring-cohort');
    expect(screen.getByTestId('grant-package-storage-p1')).toHaveTextContent('2,048 MB');
    expect(screen.getByTestId('grant-package-landing-p1')).toHaveTextContent('/welcome');
    expect(screen.getByTestId('grant-package-assignable-p1')).toHaveTextContent('Inviters: 25');

    expect(screen.getByTestId('grant-package-grants-p3-none')).toBeInTheDocument();
    expect(screen.getByTestId('grant-package-storage-p3')).toHaveTextContent('Default');
    expect(screen.getByTestId('grant-package-landing-p3')).toHaveTextContent('Default');
    expect(screen.getByTestId('grant-package-not-assignable-p3')).toBeInTheDocument();
  });

  it('marks legacy packages and shows a dash for Today when there is no daily cap', async () => {
    fetchGrantPackages.mockResolvedValue({
      data: [
        { ...row, legacy: true },
        { ...row, id: 'p3', name: 'Daily', dailyCap: 5, redeemedToday: 2 },
      ],
      meta: { currentPage: 1, totalPages: 1, total: 2 },
      reasonPolicy: { singleGrantCredits: 50_000, dailyTotalCredits: 200_000 },
    });
    renderTab();
    expect(await screen.findByTestId('grant-package-legacy-chip-p1')).toHaveTextContent('Legacy');
    expect(screen.queryByTestId('grant-package-legacy-chip-p3')).toBeNull();
    expect(screen.getByTestId('grant-package-row-p1')).not.toHaveTextContent('unlimited');
    expect(screen.getByTestId('grant-package-row-p3')).toHaveTextContent('2 / 5');
  });

  const listOf = (rows: unknown[]) =>
    fetchGrantPackages.mockResolvedValue({
      data: rows,
      meta: { currentPage: 1, totalPages: 1, total: rows.length },
      reasonPolicy: { singleGrantCredits: 50_000, dailyTotalCredits: 200_000 },
    });
  const usage = { codes: 3, activeCodes: 2, nextCodeExpiry: null, partnerDomains: 2, enabledPartnerDomains: 1 };

  it('asks the list for usage', async () => {
    renderTab();
    await screen.findByTestId('grant-package-row-p1');
    expect(fetchGrantPackages).toHaveBeenCalledWith({ page: 1, limit: 25, usage: true, status: 'active' });
  });

  describe('status filter', () => {
    const chooseStatus = async (value: string) => {
      fireEvent.click(screen.getByTestId('admin-filter-status'));
      fireEvent.click(await screen.findByTestId(`admin-filter-status-${value}`));
    };

    it('opens on Active and reads "Status: Active"', async () => {
      renderTab();
      await screen.findByTestId('grant-package-row-p1');
      expect(screen.getByTestId('admin-filter-status')).toHaveTextContent('Status: Active');
      expect(fetchGrantPackages).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'active' }));
    });

    it('refetches with Inactive and All from page 1, and clears the key for Active', async () => {
      const { rerender } = renderTab();
      await screen.findByTestId('grant-package-row-p1');

      await chooseStatus('inactive');
      expect(router.search).toMatchObject({ packagesStatus: 'inactive' });
      rerender(tree());
      await waitFor(() =>
        expect(fetchGrantPackages).toHaveBeenLastCalledWith({ page: 1, limit: 25, usage: true, status: 'inactive' })
      );

      await chooseStatus('all');
      expect(router.search).toMatchObject({ packagesStatus: 'all' });
      rerender(tree());
      await waitFor(() =>
        expect(fetchGrantPackages).toHaveBeenLastCalledWith({ page: 1, limit: 25, usage: true, status: 'all' })
      );

      await chooseStatus('active');
      expect(router.search).toMatchObject({ packagesStatus: undefined });
      rerender(tree());
      await waitFor(() =>
        expect(fetchGrantPackages).toHaveBeenLastCalledWith({ page: 1, limit: 25, usage: true, status: 'active' })
      );
    });

    it('resets paging to page 1 when the status changes', async () => {
      fetchGrantPackages.mockResolvedValue({
        data: [row],
        meta: { currentPage: 1, totalPages: 3, total: 60 },
        reasonPolicy: { singleGrantCredits: 50_000, dailyTotalCredits: 200_000 },
      });
      const { rerender } = renderTab();
      await screen.findByTestId('grant-package-row-p1');
      fireEvent.click(screen.getByRole('button', { name: /next page/i }));
      await waitFor(() => expect(fetchGrantPackages).toHaveBeenLastCalledWith(expect.objectContaining({ page: 2 })));

      await chooseStatus('inactive');
      rerender(tree());
      await waitFor(() =>
        expect(fetchGrantPackages).toHaveBeenLastCalledWith(expect.objectContaining({ page: 1, status: 'inactive' }))
      );
    });

    it.each([
      ['active', 'No active grant packages'],
      ['inactive', 'No inactive grant packages'],
      ['all', 'No grant packages yet'],
    ])('names the %s status in the empty list', async (status, title) => {
      router.search = status === 'active' ? {} : { packagesStatus: status };
      fetchGrantPackages.mockResolvedValue({
        data: [],
        meta: { currentPage: 1, totalPages: 0, total: 0 },
        reasonPolicy: { singleGrantCredits: 50_000, dailyTotalCredits: 200_000 },
      });
      renderTab();
      expect(await screen.findByText(title)).toBeInTheDocument();
    });

    it('restores the status from the URL on a fresh mount', async () => {
      router.search = { packagesStatus: 'inactive' };
      renderTab();
      await screen.findByTestId('grant-package-row-p1');
      expect(screen.getByTestId('admin-filter-status')).toHaveTextContent('Status: Inactive');
      expect(fetchGrantPackages).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'inactive' }));
    });
  });

  it('shows linked codes, partner domains and the next code expiry', async () => {
    const expiry = '2026-07-01T12:00:00.000Z';
    listOf([
      { ...row, usage: { ...usage, nextCodeExpiry: expiry } },
      { ...row, id: 'p2', usage },
    ]);
    renderTab();
    expect(await screen.findByTestId('grant-package-codes-p1')).toHaveTextContent('2 active / 3');
    expect(screen.getByTestId('grant-package-domains-p1')).toHaveTextContent('1');
    expect(screen.getByTestId('grant-package-next-expiry-p1')).toHaveTextContent(
      new Date(expiry).toLocaleDateString('en-US')
    );
    expect(screen.getByTestId('grant-package-next-expiry-p2')).toHaveTextContent('-');
  });

  it.each([
    ['total cap reached', { totalCap: 1, redeemedTotal: 1 }, 'Cap reached'],
    ['total cap of 0', { totalCap: 0, redeemedTotal: 0, redeemedToday: 0 }, 'Cap reached'],
    ['daily cap reached', { totalCap: 10, dailyCap: 1, redeemedTotal: 1, redeemedToday: 1 }, 'Daily cap reached'],
    ['both reached, total wins', { totalCap: 1, dailyCap: 1, redeemedTotal: 1, redeemedToday: 1 }, 'Cap reached'],
  ])('flags %s on the row', async (_name, over, label) => {
    listOf([{ ...row, ...over }]);
    renderTab();
    expect(await screen.findByTestId('grant-package-cap-reached-p1')).toHaveTextContent(new RegExp(`^${label}$`));
  });

  it.each([
    ['under the caps', { totalCap: 5, dailyCap: 2, redeemedTotal: 1, redeemedToday: 1 }],
    ['no daily cap, many today', { totalCap: 50, dailyCap: null, redeemedTotal: 9, redeemedToday: 9 }],
  ])('shows no cap chip %s', async (_name, over) => {
    listOf([{ ...row, ...over }]);
    renderTab();
    await screen.findByTestId('grant-package-row-p1');
    expect(screen.queryByTestId('grant-package-cap-reached-p1')).toBeNull();
  });

  it('opens the edit form from the row', async () => {
    renderTab();
    fireEvent.click(await screen.findByTestId('grant-package-actions-p1'));
    fireEvent.click(await screen.findByTestId('grant-package-edit-item-p1'));
    expect(screen.getByTestId('grant-package-name-input')).toHaveValue('Launch');
  });

  describe('delete', () => {
    const inactive = { ...row, active: false, redeemedTotal: 0, redeemedToday: 0 };
    const openDelete = async (id = 'p1') => {
      fireEvent.click(await screen.findByTestId(`grant-package-actions-${id}`));
      return screen.findByTestId(`grant-package-delete-item-${id}`);
    };

    it.each([
      ['active', { ...row }, 'Deactivate it first'],
      [
        'used by codes and rules',
        { ...inactive, usage: { ...usage, codes: 3, partnerDomains: 1 } },
        'Used by 3 codes and 1 partner domain',
      ],
    ])('disables Delete with its reason when the package is %s', async (_name, pkg, reason) => {
      listOf([pkg]);
      renderTab();
      const item = await openDelete();
      expect(item).toHaveAttribute('aria-disabled', 'true');
      expect(screen.getByTestId('grant-package-delete-reason-p1')).toHaveTextContent(reason);
    });

    it('leaves Delete to the server when only the redemption counter is set', async () => {
      listOf([{ ...inactive, redeemedTotal: 12 }]);
      renderTab();
      const item = await openDelete();
      expect(item).not.toHaveAttribute('aria-disabled', 'true');
      expect(screen.queryByTestId('grant-package-delete-reason-p1')).toBeNull();
    });

    it('deletes an unused inactive package after the name and a reason are given', async () => {
      listOf([inactive]);
      deleteGrantPackage.mockResolvedValue(undefined);
      renderTab();
      fireEvent.click(await openDelete());
      const confirm = await screen.findByTestId('grant-package-delete-dialog-confirm-btn');
      expect(confirm).toBeDisabled();
      fireEvent.click(screen.getByTestId('grant-package-delete-dialog-reason-input-preset-0'));
      type('grant-package-delete-dialog-typed-input', 'Launch');
      await waitFor(() => expect(confirm).toBeEnabled());
      fireEvent.click(confirm);
      await waitFor(() =>
        expect(deleteGrantPackage).toHaveBeenCalledWith('p1', expect.stringContaining('Created in error'))
      );
      await waitFor(() => expect(screen.queryByTestId('grant-package-delete-dialog')).toBeNull());
    });

    it('shows the server refusal beside Confirm and keeps the dialog open', async () => {
      listOf([inactive]);
      deleteGrantPackage.mockRejectedValue(new Error('This package is still referenced and cannot be deleted.'));
      renderTab();
      fireEvent.click(await openDelete());
      fireEvent.click(await screen.findByTestId('grant-package-delete-dialog-reason-input-preset-0'));
      type('grant-package-delete-dialog-typed-input', 'Launch');
      const confirm = screen.getByTestId('grant-package-delete-dialog-confirm-btn');
      await waitFor(() => expect(confirm).toBeEnabled());
      fireEvent.click(confirm);
      expect(await screen.findByTestId('grant-package-delete-dialog-hint')).toHaveTextContent(
        'still referenced and cannot be deleted'
      );
      expect(screen.getByTestId('grant-package-delete-dialog')).toBeInTheDocument();
    });
  });

  it('disables Create while the list is loading', async () => {
    fetchGrantPackages.mockReturnValue(new Promise(() => undefined));
    renderTab();
    expect(screen.getByTestId('grant-packages-create-btn')).toBeDisabled();
  });

  it('creates a small package without asking for a reason', async () => {
    renderTab();
    await waitFor(() => expect(screen.getByTestId('grant-packages-create-btn')).toBeEnabled());
    fireEvent.click(screen.getByTestId('grant-packages-create-btn'));
    type('grant-package-name-input', 'Conference');
    type('grant-package-credits-input', '100');
    type('grant-package-total-cap-input', '1');
    expect(screen.queryByTestId('grant-package-large-grant-alert')).toBeNull();
    fireEvent.click(screen.getByTestId('grant-package-save-btn'));
    await waitFor(() =>
      expect(createGrantPackage).toHaveBeenCalledWith({
        name: 'Conference',
        credits: 100,
        totalCap: 1,
        dailyCap: null,
        active: true,
        expiresAt: null,
        landingPath: null,
        entitlements: [],
        tags: [],
        storageMb: null,
        inviterDefaultPendingCap: null,
      })
    );
  });

  it('switches an Inactive view back to Active when a package is created', async () => {
    router.search = { packagesStatus: 'inactive' };
    renderTab();
    await waitFor(() => expect(screen.getByTestId('grant-packages-create-btn')).toBeEnabled());
    fireEvent.click(screen.getByTestId('grant-packages-create-btn'));
    type('grant-package-name-input', 'Conference');
    type('grant-package-credits-input', '100');
    type('grant-package-total-cap-input', '1');
    fireEvent.click(screen.getByTestId('grant-package-save-btn'));
    await waitFor(() => expect(createGrantPackage).toHaveBeenCalled());
    await waitFor(() =>
      expect(fetchGrantPackages).toHaveBeenLastCalledWith({ page: 1, limit: 25, usage: true, status: 'active' })
    );
    expect(screen.getByTestId('admin-filter-status')).toHaveTextContent('Status: Active');
  });

  it('asks for a reason once the package crosses the threshold and blocks save until given', async () => {
    renderTab();
    await waitFor(() => expect(screen.getByTestId('grant-packages-create-btn')).toBeEnabled());
    fireEvent.click(screen.getByTestId('grant-packages-create-btn'));
    type('grant-package-name-input', 'Open launch');
    type('grant-package-credits-input', '100');
    expect(screen.getByTestId('grant-package-large-grant-alert')).toBeInTheDocument();
    expect(screen.getByTestId('grant-package-save-btn')).toBeDisabled();

    type('grant-package-total-cap-input', '10');
    expect(screen.queryByTestId('grant-package-large-grant-alert')).toBeNull();
    expect(screen.getByTestId('grant-package-save-btn')).not.toBeDisabled();
  });
});
