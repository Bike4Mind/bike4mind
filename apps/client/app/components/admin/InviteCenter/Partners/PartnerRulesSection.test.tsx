import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import type { IPartnerSignupRuleDocument } from '@bike4mind/common';
import { useUser } from '@client/app/contexts/UserContext';
import { SUBSCRIPTION_PLANS } from '@bike4mind/server-utils/lib/userSubscriptions/constants';

const api = vi.hoisted(() => ({
  fetchPartnerSignupRules: vi.fn(),
  createPartnerSignupRule: vi.fn(),
  updatePartnerSignupRule: vi.fn(),
  deletePartnerSignupRule: vi.fn(),
  searchOrganizations: vi.fn(),
  fetchOrganizationById: vi.fn(),
  previewPartnerRuleBackfill: vi.fn(),
  runPartnerRuleBackfill: vi.fn(),
}));
vi.mock('@client/app/utils/partnerSignupRuleAPICalls', () => api);
const packageApi = vi.hoisted(() => ({ fetchGrantPackages: vi.fn() }));
vi.mock('@client/app/utils/grantPackageAPICalls', () => ({
  ...packageApi,
  GRANT_PACKAGES_QUERY_KEY: 'admin-grant-packages',
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import PartnerRulesSection from './PartnerRulesSection';

const appTheme = extendTheme({ ...getThemeConfig() });

const makeRule = (over: Partial<IPartnerSignupRuleDocument> = {}): IPartnerSignupRuleDocument =>
  ({
    id: 'r1',
    domain: 'partner.com',
    label: 'Partner',
    entitlements: [],
    tags: ['Partner', 'cohort-a'],
    signupCredits: 0,
    enabled: true,
    ...over,
  }) as IPartnerSignupRuleDocument;

const listOf = (rules: IPartnerSignupRuleDocument[]) => ({
  data: rules,
  meta: { total: rules.length, page: 1, limit: 20, totalPages: 1 },
});

const cappedPackage = {
  id: 'pkg1',
  name: 'Launch pack',
  credits: 100,
  totalCap: 1,
  dailyCap: null,
  redeemedTotal: 1,
  redeemedToday: 1,
  capHits: 3,
  lastCapHitAt: '2026-11-01T00:00:00.000Z',
  active: true,
};

type CurrentUser = ReturnType<typeof useUser.getState>['currentUser'];
const signInAs = (user: { isAdmin: boolean; adminPermissions?: string[] }) =>
  useUser.setState({ currentUser: user as CurrentUser });

beforeEach(() => {
  signInAs({ isAdmin: true });
  packageApi.fetchGrantPackages.mockResolvedValue({
    data: [cappedPackage],
    meta: { total: 1, page: 1, limit: 100, totalPages: 1 },
    reasonPolicy: {},
  });
});

const renderTab = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <CssVarsProvider theme={appTheme}>
        <PartnerRulesSection />
      </CssVarsProvider>
    </QueryClientProvider>
  );
};

const openRowMenu = async (domain: string) =>
  userEvent.click(await screen.findByTestId(`partner-rule-actions-${domain}`));

describe('PartnerRulesSection tags', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.searchOrganizations.mockResolvedValue([]);
    api.createPartnerSignupRule.mockResolvedValue(makeRule());
    api.updatePartnerSignupRule.mockResolvedValue(makeRule());
  });

  it('renders a rule tags in the table', async () => {
    api.fetchPartnerSignupRules.mockResolvedValue(listOf([makeRule()]));
    renderTab();

    const cell = await screen.findByTestId('partner-rule-tags-partner.com');
    expect(cell).toHaveTextContent('Partner');
    expect(cell).toHaveTextContent('cohort-a');
  });

  it('sends typed tags in the create payload', async () => {
    api.fetchPartnerSignupRules.mockResolvedValue(listOf([]));
    renderTab();

    await userEvent.click(await screen.findByTestId('partner-rule-add-btn'));
    await userEvent.type(screen.getByTestId('partner-rule-domain-input').querySelector('input')!, 'new.com');
    await userEvent.type(
      screen.getByTestId('partner-rule-tags-input').querySelector('input')!,
      'Beta{Enter}vip{Enter}'
    );
    await userEvent.click(screen.getByTestId('partner-rule-save-btn'));

    await waitFor(() => expect(api.createPartnerSignupRule).toHaveBeenCalled());
    expect(api.createPartnerSignupRule.mock.calls[0][0]).toMatchObject({ domain: 'new.com', tags: ['Beta', 'vip'] });
  });

  it('sends an empty tags array when all tags are cleared on edit', async () => {
    api.fetchPartnerSignupRules.mockResolvedValue(
      listOf([makeRule({ label: '  Partner  ', notes: ' note ', signupCredits: 5 })])
    );
    renderTab();

    await openRowMenu('partner.com');
    await userEvent.click(screen.getByTestId('partner-rule-edit-partner.com'));
    const input = screen.getByTestId('partner-rule-tags-input').querySelector('input')!;
    await userEvent.click(input);
    await userEvent.keyboard('{Backspace}{Backspace}');
    await userEvent.click(screen.getByTestId('partner-rule-save-btn'));

    await waitFor(() => expect(api.updatePartnerSignupRule).toHaveBeenCalled());
    expect(api.updatePartnerSignupRule.mock.calls[0][0]).toBe('r1');
    expect(api.updatePartnerSignupRule.mock.calls[0][1]).toEqual(
      expect.objectContaining({
        tags: [],
        label: 'Partner',
        notes: 'note',
        signupCredits: 5,
        entitlements: [],
        enabled: true,
        organizationId: null,
        subscription: null,
      })
    );
  });
});

describe('PartnerRulesSection subscription', () => {
  const plan = SUBSCRIPTION_PLANS[0];

  beforeEach(() => {
    vi.clearAllMocks();
    api.searchOrganizations.mockResolvedValue([]);
    api.createPartnerSignupRule.mockResolvedValue(makeRule());
  });

  it('sends the selected plan and months in the create payload', async () => {
    api.fetchPartnerSignupRules.mockResolvedValue(listOf([]));
    renderTab();

    await userEvent.click(await screen.findByTestId('partner-rule-add-btn'));
    await userEvent.type(screen.getByTestId('partner-rule-domain-input').querySelector('input')!, 'new.com');
    await userEvent.click(screen.getByTestId('partner-rule-subscription-select'));
    await userEvent.click(await screen.findByRole('option', { name: `${plan.name} (${plan.interval})` }));
    const months = screen.getByTestId('partner-rule-subscription-months-input').querySelector('input')!;
    await userEvent.clear(months);
    await userEvent.type(months, '6');
    await userEvent.click(screen.getByTestId('partner-rule-save-btn'));

    await waitFor(() => expect(api.createPartnerSignupRule).toHaveBeenCalled());
    expect(api.createPartnerSignupRule.mock.calls[0][0]).toMatchObject({
      subscription: { priceId: plan.priceId, durationMonths: 6 },
    });
  });

  it('sends subscription null when no plan is selected', async () => {
    api.fetchPartnerSignupRules.mockResolvedValue(listOf([]));
    renderTab();

    await userEvent.click(await screen.findByTestId('partner-rule-add-btn'));
    await userEvent.type(screen.getByTestId('partner-rule-domain-input').querySelector('input')!, 'new.com');
    await userEvent.click(screen.getByTestId('partner-rule-save-btn'));

    await waitFor(() => expect(api.createPartnerSignupRule).toHaveBeenCalled());
    expect(api.createPartnerSignupRule.mock.calls[0][0]).toMatchObject({ subscription: null });
  });

  it('renders the subscription column for rules with and without a plan', async () => {
    api.fetchPartnerSignupRules.mockResolvedValue(
      listOf([
        makeRule({ subscription: { priceId: plan.priceId, durationMonths: 3 } }),
        makeRule({ id: 'r2', domain: 'plain.com', subscription: null }),
      ])
    );
    renderTab();

    const cell = await screen.findByTestId('partner-rule-subscription-partner.com');
    expect(cell).toHaveTextContent(`${plan.name} (${plan.interval}), 3 mo`);
    expect(screen.getByTestId('partner-rule-subscription-plain.com')).toHaveTextContent('-');
  });

  it('shows the raw priceId in the edit select when the plan is no longer in the catalog', async () => {
    api.fetchPartnerSignupRules.mockResolvedValue(
      listOf([makeRule({ subscription: { priceId: 'price_removed', durationMonths: 2 } })])
    );
    renderTab();

    await openRowMenu('partner.com');
    await userEvent.click(screen.getByTestId('partner-rule-edit-partner.com'));

    await waitFor(() =>
      expect(screen.getByTestId('partner-rule-subscription-select')).toHaveTextContent('price_removed (unavailable)')
    );
  });
});

describe('PartnerRulesSection grant package', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.searchOrganizations.mockResolvedValue([]);
    api.createPartnerSignupRule.mockResolvedValue(makeRule());
  });

  it('sends the selected package in the create payload and locks the credits input', async () => {
    api.fetchPartnerSignupRules.mockResolvedValue(listOf([]));
    renderTab();

    await userEvent.click(await screen.findByTestId('partner-rule-add-btn'));
    await userEvent.type(screen.getByTestId('partner-rule-domain-input').querySelector('input')!, 'new.com');
    await waitFor(() => expect(screen.getByTestId('partner-rule-grant-package-select')).not.toBeDisabled());
    await userEvent.click(screen.getByTestId('partner-rule-grant-package-select'));
    await userEvent.click(await screen.findByTestId('partner-rule-grant-package-select-option-pkg1'));
    expect(screen.getByTestId('partner-rule-grant-package-select-usage')).toHaveTextContent('cap hit 3 times');
    expect(screen.getByTestId('partner-rule-credits-input').querySelector('input')).toBeDisabled();
    expect(screen.getByTestId('partner-rule-credits-input').querySelector('input')).toHaveValue(cappedPackage.credits);
    await userEvent.click(screen.getByTestId('partner-rule-save-btn'));

    await waitFor(() => expect(api.createPartnerSignupRule).toHaveBeenCalled());
    expect(api.createPartnerSignupRule.mock.calls[0][0]).toMatchObject({ grantPackageId: 'pkg1' });
  });

  it('shows the linked package cap hits in the rules table', async () => {
    api.fetchPartnerSignupRules.mockResolvedValue(listOf([makeRule({ grantPackageId: 'pkg1' })]));
    renderTab();

    expect(await screen.findByTestId('partner-rule-cap-hits-r1')).toHaveTextContent('3 cap hits');
    expect(screen.getByTestId('partner-rule-package-r1')).toHaveTextContent('Launch pack');
  });
});

describe('PartnerRulesSection admin frame', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.searchOrganizations.mockResolvedValue([]);
    api.deletePartnerSignupRule.mockResolvedValue(undefined);
    api.runPartnerRuleBackfill.mockResolvedValue({ added: 1 });
  });

  it('shows a section heading with the count and no count chip', async () => {
    api.fetchPartnerSignupRules.mockResolvedValue(listOf([makeRule()]));
    renderTab();

    expect(await screen.findByRole('heading', { level: 2, name: 'Partner signups (1)' })).toBeInTheDocument();
    expect(screen.queryByTestId('partner-rule-count')).not.toBeInTheDocument();
  });

  it('opens the existing rule for editing when its domain cell is activated', async () => {
    api.fetchPartnerSignupRules.mockResolvedValue(
      listOf([makeRule({ label: 'Partner label', notes: 'Saved note', signupCredits: 5 })])
    );
    renderTab();
    const row = await screen.findByTestId('partner-rule-row-partner.com');
    await userEvent.click(within(row).getByText('partner.com', { exact: true }));

    expect(screen.getByTestId('partner-rule-modal')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Edit signup rule' })).toBeInTheDocument();
    const domain = within(screen.getByTestId('partner-rule-domain-input')).getByRole('textbox');
    expect(domain).toBeDisabled();
    expect(domain).toHaveValue('partner.com');
    expect(within(screen.getByTestId('partner-rule-label-input')).getByRole('textbox')).toHaveValue('Partner label');
    expect(within(screen.getByTestId('partner-rule-notes-input')).getByRole('textbox')).toHaveValue('Saved note');
    expect(within(screen.getByTestId('partner-rule-credits-input')).getByRole('spinbutton')).toHaveValue(5);
    expect(api.createPartnerSignupRule).not.toHaveBeenCalled();
    expect(api.updatePartnerSignupRule).not.toHaveBeenCalled();
  });

  it('offers Add rule from the empty state', async () => {
    api.fetchPartnerSignupRules.mockResolvedValue(listOf([]));
    renderTab();

    expect(await screen.findByTestId('admin-empty-state')).toHaveTextContent('No partner signup rules yet');
    await userEvent.click(screen.getByTestId('partner-rule-empty-add-btn'));
    expect(screen.getByTestId('partner-rule-modal')).toBeInTheDocument();
  });

  it('clears a search that matches nothing', async () => {
    api.fetchPartnerSignupRules.mockResolvedValue(listOf([]));
    renderTab();

    await userEvent.type(await screen.findByTestId('partner-rule-search-input'), 'zzz');
    expect(await screen.findByText('No rules match this search')).toBeInTheDocument();
    await userEvent.click(screen.getByTestId('partner-rule-clear-search-btn'));
    expect(screen.getByTestId('partner-rule-search-input')).toHaveValue('');
  });

  it('keeps delete out of the row until the menu opens, then confirms through the dialog', async () => {
    api.fetchPartnerSignupRules.mockResolvedValue(listOf([makeRule()]));
    renderTab();

    await screen.findByTestId('partner-rule-row-partner.com');
    expect(screen.queryByTestId('partner-rule-delete-partner.com')).not.toBeInTheDocument();
    await openRowMenu('partner.com');
    await userEvent.click(screen.getByTestId('partner-rule-delete-partner.com'));

    expect(screen.getByTestId('partner-rule-delete-modal')).toBeInTheDocument();
    expect(api.deletePartnerSignupRule).not.toHaveBeenCalled();
    await userEvent.click(screen.getByTestId('partner-rule-delete-modal-reason-input-preset-0'));
    expect(screen.getByTestId('partner-rule-delete-confirm-btn')).toBeDisabled();
    await userEvent.type(screen.getByTestId('partner-rule-delete-modal-typed-input'), 'partner.com');
    await userEvent.click(screen.getByTestId('partner-rule-delete-confirm-btn'));
    await waitFor(() => expect(api.deletePartnerSignupRule).toHaveBeenCalledTimes(1));
    expect(api.deletePartnerSignupRule.mock.calls[0][0]).toBe('r1');
  });

  it('reports a failed backfill preview and blocks confirmation until a retry succeeds', async () => {
    const retryPreview = Promise.withResolvers<unknown>();
    api.fetchPartnerSignupRules.mockResolvedValue(listOf([makeRule({ organizationId: 'org1' })]));
    api.previewPartnerRuleBackfill
      .mockRejectedValueOnce(new Error('Preview unavailable'))
      .mockReturnValueOnce(retryPreview.promise);
    renderTab();

    await openRowMenu('partner.com');
    await userEvent.click(screen.getByTestId('partner-rule-backfill-partner.com'));
    expect(await screen.findByTestId('admin-error-state')).toHaveTextContent('Preview unavailable');
    expect(screen.queryByTestId('partner-rule-backfill-preview')).not.toBeInTheDocument();
    await userEvent.click(screen.getByTestId('partner-rule-backfill-modal-reason-input-preset-0'));
    expect(screen.getByTestId('partner-rule-backfill-confirm-btn')).toBeDisabled();
    expect(api.runPartnerRuleBackfill).not.toHaveBeenCalled();

    await userEvent.click(screen.getByTestId('admin-error-retry-btn'));
    expect(screen.getByTestId('partner-rule-backfill-confirm-btn')).toBeDisabled();
    retryPreview.resolve({ matched: 1, sample: [], seats: 5, projectedSeats: 5, stripeBilled: false });
    await waitFor(() => expect(screen.getByTestId('partner-rule-backfill-confirm-btn')).toBeEnabled());
    await userEvent.click(screen.getByTestId('partner-rule-backfill-confirm-btn'));
    await waitFor(() => expect(api.runPartnerRuleBackfill).toHaveBeenCalledWith('r1'));
  });

  it('blocks a cached backfill preview while refreshing and after that refresh fails', async () => {
    const refreshPreview = Promise.withResolvers<unknown>();
    api.fetchPartnerSignupRules.mockResolvedValue(listOf([makeRule({ organizationId: 'org1' })]));
    api.previewPartnerRuleBackfill
      .mockResolvedValueOnce({ matched: 1, sample: [], seats: 5, projectedSeats: 5, stripeBilled: false })
      .mockReturnValueOnce(refreshPreview.promise);
    renderTab();

    await openRowMenu('partner.com');
    await userEvent.click(screen.getByTestId('partner-rule-backfill-partner.com'));
    await userEvent.click(await screen.findByTestId('partner-rule-backfill-modal-reason-input-preset-0'));
    await waitFor(() => expect(screen.getByTestId('partner-rule-backfill-confirm-btn')).toBeEnabled());
    await userEvent.click(screen.getByTestId('partner-rule-backfill-modal-cancel-btn'));

    await openRowMenu('partner.com');
    await userEvent.click(screen.getByTestId('partner-rule-backfill-partner.com'));
    await userEvent.click(await screen.findByTestId('partner-rule-backfill-modal-reason-input-preset-0'));
    expect(screen.getByTestId('partner-rule-backfill-confirm-btn')).toBeDisabled();
    refreshPreview.reject(new Error('Refresh unavailable'));
    expect(await screen.findByTestId('admin-error-state')).toHaveTextContent('Refresh unavailable');
    expect(screen.getByTestId('partner-rule-backfill-confirm-btn')).toBeDisabled();
    expect(api.runPartnerRuleBackfill).not.toHaveBeenCalled();
  });

  it('blocks the backfill when the dry run matches no one', async () => {
    api.fetchPartnerSignupRules.mockResolvedValue(listOf([makeRule({ organizationId: 'org1' })]));
    api.previewPartnerRuleBackfill.mockResolvedValue({
      matched: 0,
      sample: [],
      seats: 5,
      projectedSeats: 5,
      stripeBilled: false,
    });
    renderTab();

    await openRowMenu('partner.com');
    await userEvent.click(screen.getByTestId('partner-rule-backfill-partner.com'));

    await userEvent.click(await screen.findByTestId('partner-rule-backfill-modal-reason-input-preset-0'));
    expect(await screen.findByTestId('partner-rule-backfill-modal-hint')).toHaveTextContent('No existing users match');
    expect(screen.getByTestId('partner-rule-backfill-confirm-btn')).toBeDisabled();
  });

  it('sends the chosen page size as the limit and returns to page 1', async () => {
    api.fetchPartnerSignupRules.mockResolvedValue({
      data: [makeRule()],
      meta: { total: 60, page: 1, limit: 25, totalPages: 3 },
    });
    renderTab();

    await screen.findByTestId('partner-rule-row-partner.com');
    await userEvent.click(screen.getByTestId('admin-table-next-btn'));
    await waitFor(() =>
      expect(api.fetchPartnerSignupRules).toHaveBeenLastCalledWith(expect.objectContaining({ page: 2 }))
    );
    await userEvent.click(screen.getByTestId('admin-table-page-size'));
    await userEvent.click(await screen.findByTestId('admin-table-page-size-50'));

    await waitFor(() =>
      expect(api.fetchPartnerSignupRules).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 50, page: 1 }))
    );
  });

  it('does not open the edit form when the disabled Enabled switch is clicked', async () => {
    api.fetchPartnerSignupRules.mockResolvedValue(listOf([makeRule()]));
    api.updatePartnerSignupRule.mockReturnValue(new Promise(() => {}));
    renderTab();

    const toggle = await screen.findByRole('switch', { name: 'Enable rule for partner.com' });
    await userEvent.click(toggle);
    await waitFor(() => expect(api.updatePartnerSignupRule).toHaveBeenCalledTimes(1));
    // userEvent refuses pointer-events:none targets; a real click on the disabled switch lands on its ancestors.
    fireEvent.click(screen.getByTestId('partner-rule-toggle-partner.com'));
    expect(screen.queryByTestId('partner-rule-modal')).not.toBeInTheDocument();
  });
});

describe('PartnerRulesSection for a delegated admin', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.searchOrganizations.mockResolvedValue([]);
    api.fetchPartnerSignupRules.mockResolvedValue(listOf([makeRule({ organizationId: 'org1' })]));
  });

  it('blocks create, edit, toggle and backfill without identity:manage', async () => {
    signInAs({ isAdmin: false, adminPermissions: ['settings:manage', 'support:read'] });
    renderTab();

    expect(await screen.findByTestId('partner-rule-add-btn')).toHaveProperty('disabled', true);
    expect(
      (await screen.findByTestId('partner-rule-toggle-partner.com')).closest(
        '[data-testid="admin-missing-permission-action"]'
      )
    ).not.toBeNull();
    await openRowMenu('partner.com');
    expect((await screen.findByTestId('partner-rule-edit-partner.com')).getAttribute('aria-disabled')).toBe('true');
    expect(screen.getByTestId('partner-rule-backfill-partner.com').getAttribute('aria-disabled')).toBe('true');
  });

  it('enables create and edit but blocks backfill with the full-admin reason for identity:manage', async () => {
    signInAs({ isAdmin: false, adminPermissions: ['identity:manage'] });
    renderTab();

    expect(await screen.findByTestId('partner-rule-add-btn')).toHaveProperty('disabled', false);
    await openRowMenu('partner.com');
    expect((await screen.findByTestId('partner-rule-edit-partner.com')).getAttribute('aria-disabled')).not.toBe('true');
    const backfill = screen.getByTestId('partner-rule-backfill-partner.com');
    expect(backfill.getAttribute('aria-disabled')).toBe('true');
    expect(backfill.closest('[data-testid="admin-missing-permission-action"]')?.getAttribute('aria-label')).toBe(
      'Only full administrators can perform this action'
    );
  });

  it('leaves backfill open for a full admin', async () => {
    signInAs({ isAdmin: true });
    renderTab();
    await openRowMenu('partner.com');
    expect((await screen.findByTestId('partner-rule-backfill-partner.com')).getAttribute('aria-disabled')).not.toBe(
      'true'
    );
  });

  it('blocks the Enabled toggle on a rule that grants anything, with the reason, for a delegate', async () => {
    signInAs({ isAdmin: false, adminPermissions: ['identity:manage'] });
    renderTab();

    const toggle = await screen.findByTestId('partner-rule-toggle-partner.com');
    expect(toggle.closest('[data-testid="admin-missing-permission-action"]')?.getAttribute('aria-label')).toBe(
      'Only full administrators can save a partner signup rule that grants an organization'
    );
  });

  it('blocks delete with a settings:manage reason but keeps the toggle enabled for identity:manage alone', async () => {
    signInAs({ isAdmin: false, adminPermissions: ['identity:manage'] });
    api.fetchPartnerSignupRules.mockResolvedValue(listOf([makeRule()]));
    renderTab();

    const toggle = await screen.findByTestId('partner-rule-toggle-partner.com');
    expect(toggle.closest('[data-testid="admin-missing-permission-action"]')).toBeNull();
    await openRowMenu('partner.com');
    const del = await screen.findByTestId('partner-rule-delete-partner.com');
    expect(del.getAttribute('aria-disabled')).toBe('true');
    expect(del.closest('[data-testid="admin-missing-permission-action"]')?.getAttribute('aria-label')).toBe(
      'Missing permission: settings:manage'
    );
  });

  it('does not open the editor from a row click and leaves delete enabled for settings:manage alone', async () => {
    signInAs({ isAdmin: false, adminPermissions: ['settings:manage'] });
    renderTab();

    const row = await screen.findByTestId('partner-rule-row-partner.com');
    await userEvent.click(within(row).getByText('partner.com', { exact: true }));
    expect(screen.queryByTestId('partner-rule-modal')).not.toBeInTheDocument();
    await openRowMenu('partner.com');
    expect((await screen.findByTestId('partner-rule-delete-partner.com')).getAttribute('aria-disabled')).not.toBe(
      'true'
    );
  });
});

describe('PartnerRulesSection form for an identity:manage delegate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.searchOrganizations.mockResolvedValue([]);
    signInAs({ isAdmin: false, adminPermissions: ['identity:manage'] });
  });

  it('locks the grant fields on a new rule, pins credits at 0 and still allows saving', async () => {
    api.fetchPartnerSignupRules.mockResolvedValue(listOf([]));
    renderTab();
    await userEvent.click(await screen.findByTestId('partner-rule-add-btn'));

    const credits = (await screen.findByTestId('partner-rule-credits-input')).querySelector('input');
    expect(credits).toHaveValue(0);
    expect(credits).toBeDisabled();
    expect(screen.getByTestId('partner-rule-subscription-select').closest('.Mui-disabled')).not.toBeNull();
    expect(screen.getByTestId('partner-rule-grant-package-select').closest('.Mui-disabled')).not.toBeNull();
    expect(screen.getByTestId('partner-rule-org-input').querySelector('input')).toBeDisabled();
    expect(screen.getByTestId('partner-rule-entitlements-input').querySelector('input')).toBeDisabled();
    expect(screen.getByTestId('partner-rule-tags-input').querySelector('input')).not.toBeDisabled();
    expect(screen.getByTestId('partner-rule-grant-fields-locked')).toBeInTheDocument();
    expect(screen.queryByTestId('partner-rule-save-blocked')).toBeNull();
    expect(screen.getByTestId('partner-rule-save-btn')).not.toBeDisabled();
  });

  it.each([
    ['signup credits', { signupCredits: 50 }],
    ['entitlements', { entitlements: ['meetings:pro'] }],
  ])('disables Save with the reason when editing a rule that already grants %s', async (label, grant) => {
    api.fetchPartnerSignupRules.mockResolvedValue(listOf([makeRule(grant)]));
    renderTab();
    await openRowMenu('partner.com');
    await userEvent.click(await screen.findByTestId('partner-rule-edit-partner.com'));

    expect(await screen.findByTestId('partner-rule-save-blocked')).toHaveTextContent(
      `Only full administrators can save a partner signup rule that grants ${label}`
    );
    expect(screen.getByTestId('partner-rule-save-btn')).toBeDisabled();
  });

  it('blocks the toggle and Save for a rule with a managed tag until the tag is removed', async () => {
    api.fetchPartnerSignupRules.mockResolvedValue(listOf([makeRule({ tags: ['meetings'] })]));
    renderTab();
    const reason = 'Only full administrators can save a partner signup rule that adds a managed tag';
    const toggle = await screen.findByTestId('partner-rule-toggle-partner.com');
    expect(toggle.closest('[data-testid="admin-missing-permission-action"]')?.getAttribute('aria-label')).toBe(reason);

    await openRowMenu('partner.com');
    await userEvent.click(await screen.findByTestId('partner-rule-edit-partner.com'));
    expect(await screen.findByTestId('partner-rule-save-blocked')).toHaveTextContent(reason);
    expect(screen.getByTestId('partner-rule-save-btn')).toBeDisabled();

    await userEvent.click(screen.getByTestId('partner-rule-tags-input').querySelector('input')!);
    await userEvent.keyboard('{Backspace}');
    expect(screen.queryByTestId('partner-rule-save-blocked')).toBeNull();
    expect(screen.getByTestId('partner-rule-save-btn')).not.toBeDisabled();
  });

  it('keeps the toggle and Save open for a rule with only plain tags', async () => {
    api.fetchPartnerSignupRules.mockResolvedValue(listOf([makeRule({ tags: ['beta'] })]));
    renderTab();
    const toggle = await screen.findByTestId('partner-rule-toggle-partner.com');
    expect(toggle.closest('[data-testid="admin-missing-permission-action"]')).toBeNull();

    await openRowMenu('partner.com');
    await userEvent.click(await screen.findByTestId('partner-rule-edit-partner.com'));
    expect(await screen.findByTestId('partner-rule-save-btn')).not.toBeDisabled();
  });

  it('leaves the grant fields and Save open for a full admin', async () => {
    signInAs({ isAdmin: true });
    api.fetchPartnerSignupRules.mockResolvedValue(listOf([makeRule({ signupCredits: 50 })]));
    renderTab();
    await openRowMenu('partner.com');
    await userEvent.click(await screen.findByTestId('partner-rule-edit-partner.com'));

    expect((await screen.findByTestId('partner-rule-credits-input')).querySelector('input')).not.toBeDisabled();
    expect(screen.queryByTestId('partner-rule-grant-fields-locked')).toBeNull();
    expect(screen.queryByTestId('partner-rule-save-blocked')).toBeNull();
    expect(screen.getByTestId('partner-rule-save-btn')).not.toBeDisabled();
  });
});
