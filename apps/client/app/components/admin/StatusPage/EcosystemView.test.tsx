import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getThemeConfig } from '@client/app/utils/themes';
import { UndoToastProvider } from '../shared';
import { EcosystemView } from './EcosystemView';

const { getMock, postMock, patchMock, deleteMock } = vi.hoisted(() => ({
  getMock: vi.fn(),
  postMock: vi.fn(),
  patchMock: vi.fn(),
  deleteMock: vi.fn(),
}));
vi.mock('@client/app/contexts/ApiContext', () => ({
  api: { get: getMock, post: postMock, patch: patchMock, delete: deleteMock },
}));
const user = vi.hoisted(() => ({
  currentUser: { isAdmin: false, adminPermissions: ['status:manage'] } as {
    isAdmin: boolean;
    adminPermissions?: string[];
  },
}));
vi.mock('@client/app/contexts/UserContext', () => ({ useUser: () => ({ currentUser: user.currentUser }) }));

const theme = extendTheme({ ...getThemeConfig() });
const BASE = '/api/admin/status-page';
const KEY = 'acme-docs';

const product = (overrides: Record<string, unknown> = {}) => ({
  key: KEY,
  publicSlug: KEY,
  name: 'Acme docs',
  order: 0,
  lifecycle: 'pending',
  hosting: 'external',
  monitoring: 'contract',
  dependsOn: ['web-app'],
  dependsOnSlugs: ['web-app'],
  sites: [
    {
      key: 'main',
      publicSlug: 'main',
      name: 'Docs site',
      url: 'https://docs.example.com',
      order: 0,
      probeKeys: ['acme.contract'],
    },
  ],
  ownerIds: [],
  linkedClientId: 'b4m_acme_1234abcd',
  version: 1,
  createdBy: 'a',
  createdAt: '2026-12-04T10:00:00.000Z',
  updatedAt: '2026-12-04T10:00:00.000Z',
  ...overrides,
});

const detail = {
  dependsOn: [{ componentKey: 'web-app', slug: 'web-app' }],
  openAlerts: [{ id: 'x1', rule: 'silent', openedAt: '2026-12-04T09:00:00.000Z', lastNotifiedAt: null }],
  lastCheck: {
    tickFinishedAt: '2026-12-04T10:04:00.000Z',
    product: {
      probeKey: 'product:acme',
      result: {
        at: '2026-12-04T10:03:00.000Z',
        tier: 'admin',
        outcome: 'skipped',
        latencyMs: null,
        statusCode: null,
        errorClass: 'blocked_address',
        errorDetail: null,
      },
    },
    results: [
      {
        siteKey: 'main',
        probeKey: 'acme.contract',
        result: {
          at: '2026-12-04T10:03:00.000Z',
          tier: 'detailed',
          outcome: 'fail',
          latencyMs: 812,
          statusCode: 503,
          errorClass: 'http_503',
          errorDetail: null,
        },
      },
    ],
  },
};

let rows: Record<string, unknown>[] = [];

function renderView() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <CssVarsProvider theme={theme}>
        <UndoToastProvider>
          <EcosystemView />
        </UndoToastProvider>
      </CssVarsProvider>
    </QueryClientProvider>
  );
}

beforeEach(() => {
  user.currentUser = { isAdmin: false, adminPermissions: ['status:manage'] };
  rows = [product()];
  for (const mock of [getMock, postMock, patchMock, deleteMock]) mock.mockReset();
  getMock.mockImplementation(async (url: string) => {
    if (url === `${BASE}/products`) return { data: { products: rows } };
    if (url === `${BASE}/products/${KEY}`) {
      const { dependsOnSlugs: _slugs, ...stored } = rows[0];
      return { data: { product: stored, ...detail } };
    }
    throw new Error(`unexpected GET ${url}`);
  });
});

const openMenu = async () => fireEvent.click(await screen.findByTestId(`status-product-actions-${KEY}`));

describe('EcosystemView', () => {
  it('lets a status:manage delegate onboard a pending product but not set egress', async () => {
    renderView();
    expect(await screen.findByTestId(`status-product-state-${KEY}`)).toHaveTextContent('Pending');
    expect(screen.getByTestId(`status-product-egress-needed-${KEY}`)).toBeInTheDocument();

    await openMenu();
    const egressItem = await screen.findByTestId(`status-product-egress-${KEY}`);
    expect(egressItem).toHaveTextContent('(full admins only)');
    expect(egressItem).toHaveAttribute('aria-disabled', 'true');
    fireEvent.keyDown(egressItem, { key: 'Escape' });

    postMock.mockResolvedValueOnce({ data: { product: product({ key: 'acme-blog', publicSlug: 'acme-blog' }) } });
    fireEvent.click(screen.getByTestId('status-product-new-btn'));
    const confirm = await screen.findByTestId('status-product-create-dialog-confirm-btn');
    expect(confirm).toBeDisabled();
    fireEvent.change(screen.getByTestId('status-product-create-dialog-key'), { target: { value: 'acme-blog' } });
    fireEvent.change(screen.getByTestId('status-product-create-dialog-publicSlug'), { target: { value: 'acme-blog' } });
    fireEvent.change(screen.getByTestId('status-product-create-dialog-name'), { target: { value: 'Acme blog' } });
    fireEvent.click(confirm);

    await waitFor(() =>
      expect(postMock).toHaveBeenCalledWith(`${BASE}/products`, {
        key: 'acme-blog',
        publicSlug: 'acme-blog',
        name: 'Acme blog',
        hosting: 'external',
        monitoring: 'manual',
        dependsOn: [],
        sites: [],
      })
    );
    expect(await screen.findByTestId('status-ecosystem-notice')).toHaveTextContent(
      'full administrator sets its egress'
    );
  });

  it('blocks publishing until egress is set', async () => {
    renderView();
    await openMenu();
    fireEvent.click(await screen.findByTestId(`status-product-publish-${KEY}`));
    expect(await screen.findByTestId('status-product-publish-dialog-hint')).toHaveTextContent(
      'must set egress before this product can be published'
    );
    expect(screen.getByTestId('status-product-publish-dialog-confirm-btn')).toBeDisabled();
  });

  it('blocks publishing a hub derived product until it runs on a component', async () => {
    rows = [product({ hosting: 'hub', monitoring: 'derived', dependsOn: [], dependsOnSlugs: [] })];
    renderView();
    await openMenu();
    fireEvent.click(await screen.findByTestId(`status-product-publish-${KEY}`));
    expect(await screen.findByTestId('status-product-publish-dialog-hint')).toHaveTextContent(
      'Add at least one component this product runs on'
    );
    expect(screen.getByTestId('status-product-publish-dialog-confirm-btn')).toBeDisabled();
  });

  it('hints the missing dependency once a hub derived product runs on nothing', async () => {
    rows = [product({ hosting: 'hub', monitoring: 'derived', dependsOn: ['web'], dependsOnSlugs: ['web-app'] })];
    renderView();
    await openMenu();
    fireEvent.click(await screen.findByTestId(`status-product-edit-${KEY}`));
    const field = await screen.findByTestId('status-product-edit-dialog-dependsOn');
    expect(screen.queryByTestId('status-product-edit-dialog-dependency-note')).toBeNull();
    fireEvent.change(field, { target: { value: ' , ' } });
    expect(await screen.findByTestId('status-product-edit-dialog-dependency-note')).toBeInTheDocument();
  });

  it('lets a full admin complete the egress fields', async () => {
    user.currentUser = { isAdmin: true };
    postMock.mockResolvedValueOnce({ data: { product: product({ version: 2 }) } });
    renderView();
    await openMenu();
    fireEvent.click(await screen.findByTestId(`status-product-egress-${KEY}`));
    fireEvent.change(await screen.findByTestId('status-product-egress-dialog-check-url'), {
      target: { value: 'https://docs.example.com/health' },
    });
    fireEvent.click(screen.getByTestId('status-product-egress-dialog-reason-input-preset-0'));
    fireEvent.click(screen.getByTestId('status-product-egress-dialog-confirm-btn'));

    await waitFor(() =>
      expect(postMock).toHaveBeenCalledWith(`${BASE}/products/${KEY}/egress`, {
        version: 1,
        reason: 'Reviewed the probe target',
        checkUrl: 'https://docs.example.com/health',
        allowedHosts: ['docs.example.com'],
      })
    );
    expect(await screen.findByTestId('status-ecosystem-notice')).toHaveTextContent('Egress saved.');
  });

  it('shows the linked app open alerts and the last check result in the drawer', async () => {
    renderView();
    fireEvent.click(await screen.findByTestId(`status-product-row-${KEY}`));
    const drawer = await screen.findByTestId('status-product-drawer');
    expect(await within(drawer).findByTestId('status-product-alert-silent')).toHaveTextContent('Silent');
    expect(within(drawer).getByTestId('status-product-check-acme.contract')).toHaveTextContent('Failed');
    expect(within(drawer).getByTestId('status-product-check-table')).toHaveTextContent('HTTP 503 - 812 ms - http_503');
    expect(within(drawer).getByTestId('status-product-check-product:acme')).toBeInTheDocument();
    expect(within(drawer).getByTestId('status-product-check-table')).toHaveTextContent('blocked_address');
    expect(within(drawer).getByTestId('status-product-egress-card')).toBeInTheDocument();
  });

  it('shows each status domain with its last check, and a removed one that still redirects', async () => {
    rows = [
      product({
        statusDomains: [
          {
            host: 'status.acme.example',
            addedAt: '2026-12-04T10:00:00.000Z',
            lastCheck: {
              at: '2026-12-04T10:03:00.000Z',
              verified: false,
              reason: 'not_redirect',
              detail: 'answered 404',
              redirectsHere: false,
            },
          },
          {
            host: 'old.acme.example',
            addedAt: '2026-12-01T10:00:00.000Z',
            removedAt: '2026-12-03T10:00:00.000Z',
            lastCheck: {
              at: '2026-12-04T10:03:00.000Z',
              verified: false,
              reason: 'missing_marker',
              redirectsHere: true,
            },
          },
        ],
      }),
    ];
    renderView();
    fireEvent.click(await screen.findByTestId(`status-product-row-${KEY}`));
    const drawer = await screen.findByTestId('status-product-drawer');
    expect(await within(drawer).findByTestId('status-product-status-domain-status.acme.example')).toHaveTextContent(
      'Not a redirect'
    );
    expect(within(drawer).getByTestId('status-product-status-domains')).toHaveTextContent('answered 404');
    expect(within(drawer).getByTestId('status-product-status-domain-old.acme.example')).toHaveTextContent(
      'Removed, still redirects'
    );
  });

  it('sends the live status domains on edit, so a cleared one is removed', async () => {
    rows = [product({ statusDomains: [{ host: 'status.acme.example', addedAt: '2026-12-04T10:00:00.000Z' }] })];
    patchMock.mockResolvedValueOnce({ data: { product: product({ version: 2 }) } });
    renderView();
    await openMenu();
    fireEvent.click(await screen.findByTestId(`status-product-edit-${KEY}`));
    const field = await screen.findByTestId('status-product-edit-dialog-statusDomains');
    expect(field).toHaveValue('status.acme.example');
    fireEvent.change(field, { target: { value: '' } });
    fireEvent.click(screen.getByTestId('status-product-edit-dialog-reason-input-preset-0'));
    fireEvent.click(screen.getByTestId('status-product-edit-dialog-confirm-btn'));
    await waitFor(() =>
      expect(patchMock).toHaveBeenCalledWith(
        `${BASE}/products/${KEY}`,
        expect.objectContaining({ version: 1, statusDomains: [] })
      )
    );
    expect(patchMock.mock.calls[0][1]).not.toHaveProperty('name');
  });

  it('sends only the changed fields on edit, and a removed site as retired', async () => {
    const blog = {
      key: 'blog',
      publicSlug: 'blog',
      name: 'Blog',
      url: 'https://blog.example.com',
      order: 1,
      probeKeys: [],
    };
    rows = [product({ sites: [...(product().sites as object[]), blog] })];
    patchMock.mockResolvedValueOnce({ data: { product: product({ version: 2 }) } });
    renderView();
    await openMenu();
    fireEvent.click(await screen.findByTestId(`status-product-edit-${KEY}`));
    fireEvent.change(await screen.findByTestId('status-product-edit-dialog-name'), {
      target: { value: 'Acme handbook' },
    });
    fireEvent.click(screen.getByTestId('status-product-edit-dialog-site-0-remove'));
    fireEvent.click(screen.getByTestId('status-product-edit-dialog-reason-input-preset-0'));
    fireEvent.click(screen.getByTestId('status-product-edit-dialog-confirm-btn'));

    await waitFor(() =>
      expect(patchMock).toHaveBeenCalledWith(`${BASE}/products/${KEY}`, {
        version: 1,
        reason: 'Correct the product details',
        name: 'Acme handbook',
        sites: [
          { ...blog, order: 0 },
          {
            key: 'main',
            publicSlug: 'main',
            name: 'Docs site',
            url: 'https://docs.example.com',
            order: 0,
            probeKeys: ['acme.contract'],
            retired: true,
          },
        ],
      })
    );
  });

  it('keeps a support reader read-only and out of egress', async () => {
    user.currentUser = { isAdmin: false, adminPermissions: ['support:read'] };
    renderView();
    expect(await screen.findByTestId(`status-product-state-${KEY}`)).toBeInTheDocument();
    expect(screen.queryByTestId(`status-product-egress-needed-${KEY}`)).not.toBeInTheDocument();
    expect(screen.getByTestId('status-product-new-btn')).toBeDisabled();
    expect(screen.getByTestId(`status-product-actions-${KEY}`)).toBeDisabled();

    fireEvent.click(screen.getByTestId(`status-product-row-${KEY}`));
    const drawer = await screen.findByTestId('status-product-drawer');
    await within(drawer).findByTestId('status-product-alert-silent');
    expect(within(drawer).queryByTestId('status-product-egress-card')).not.toBeInTheDocument();
  });
});
