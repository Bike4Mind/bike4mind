import type { ReactNode } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { getThemeConfig } from '@client/app/utils/themes';
import type { IOrganizationDocument, WithId } from '@bike4mind/common';
import OrganizationOfficialPublishingCard from './OrganizationOfficialPublishingCard';

const setOrganizationOfficialPublishing = vi.hoisted(() => vi.fn());
const getOfficialPostCount = vi.hoisted(() => vi.fn());

vi.mock('@client/app/utils/organizationAPICalls', () => ({
  getOfficialPostCount: (...args: unknown[]) => getOfficialPostCount(...args),
  setOrganizationOfficialPublishing: (...args: unknown[]) => setOrganizationOfficialPublishing(...args),
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const adminUser = vi.hoisted(() => ({
  current: { id: 'admin-1', isAdmin: true, adminPermissions: [] as string[], roleAdminPermissions: [] as string[] },
}));
vi.mock('@client/app/contexts/UserContext', () => ({ useUser: () => ({ currentUser: adminUser.current }) }));
const FULL_ADMIN = adminUser.current;
const NO_PERMISSION = { id: 'd', isAdmin: false, adminPermissions: ['support:read'], roleAdminPermissions: [] };

const appTheme = extendTheme({ ...getThemeConfig() });
const renderCard = (org: WithId<IOrganizationDocument>) => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>
      <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
    </QueryClientProvider>
  );
  render(<OrganizationOfficialPublishingCard org={org} />, { wrapper: Wrapper });
};

const makeOrg = (overrides: Partial<IOrganizationDocument> = {}): WithId<IOrganizationDocument> =>
  ({ id: 'org1', name: 'Acme', personal: false, ...overrides }) as WithId<IOrganizationDocument>;

const slugInput = () => screen.getByTestId('org-official-publishing-slug-input') as HTMLInputElement;
const type = (value: string) => fireEvent.change(slugInput(), { target: { value } });
const pickReason = (dialog: string) => fireEvent.click(screen.getByTestId(`${dialog}-reason-input-preset-0`));

describe('OrganizationOfficialPublishingCard', () => {
  beforeEach(() => {
    adminUser.current = FULL_ADMIN;
    setOrganizationOfficialPublishing.mockReset();
    getOfficialPostCount.mockReset().mockResolvedValue(0);
  });

  it.each([
    [1, '1 official post and the feed stop loading'],
    [12, '12 official posts and the feed stop loading'],
  ])('says how many posts turning off takes down (%i)', async (count, text) => {
    getOfficialPostCount.mockResolvedValue(count);
    renderCard(makeOrg({ slug: 'acme', officialPublishing: { enabled: true, verifiedAt: new Date() } }));
    expect(getOfficialPostCount).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('org-official-publishing-turn-off-btn'));
    await waitFor(() => expect(screen.getByTestId('org-official-publishing-off-dialog')).toHaveTextContent(text));
    expect(getOfficialPostCount).toHaveBeenCalledWith('org1');
  });

  it('shows no number on reopening until the current count is read', async () => {
    getOfficialPostCount.mockResolvedValueOnce(1);
    renderCard(makeOrg({ slug: 'acme', officialPublishing: { enabled: true, verifiedAt: new Date() } }));
    const dialog = () => screen.getByTestId('org-official-publishing-off-dialog');
    fireEvent.click(screen.getByTestId('org-official-publishing-turn-off-btn'));
    await waitFor(() => expect(dialog()).toHaveTextContent('1 official post and'));
    fireEvent.click(screen.getByTestId('org-official-publishing-off-dialog-cancel-btn'));
    await waitFor(() => expect(screen.queryByTestId('org-official-publishing-off-dialog')).toBeNull());

    let finishRead: (count: number) => void = () => undefined;
    getOfficialPostCount.mockReturnValueOnce(new Promise<number>(resolve => (finishRead = resolve)));
    fireEvent.click(screen.getByTestId('org-official-publishing-turn-off-btn'));
    await waitFor(() => expect(getOfficialPostCount).toHaveBeenCalledTimes(2));
    expect(dialog()).toHaveTextContent('Official posts and the feed');
    expect(dialog()).not.toHaveTextContent('1 official post');
    finishRead(2);
    await waitFor(() => expect(dialog()).toHaveTextContent('2 official posts and'));
  });

  it('shows no number when the read on reopening fails', async () => {
    getOfficialPostCount.mockResolvedValueOnce(1);
    renderCard(makeOrg({ slug: 'acme', officialPublishing: { enabled: true, verifiedAt: new Date() } }));
    const dialog = () => screen.getByTestId('org-official-publishing-off-dialog');
    fireEvent.click(screen.getByTestId('org-official-publishing-turn-off-btn'));
    await waitFor(() => expect(dialog()).toHaveTextContent('1 official post and'));
    fireEvent.click(screen.getByTestId('org-official-publishing-off-dialog-cancel-btn'));
    await waitFor(() => expect(screen.queryByTestId('org-official-publishing-off-dialog')).toBeNull());

    getOfficialPostCount.mockRejectedValueOnce(new Error('offline'));
    fireEvent.click(screen.getByTestId('org-official-publishing-turn-off-btn'));
    await waitFor(() => expect(getOfficialPostCount).toHaveBeenCalledTimes(2));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(dialog()).toHaveTextContent('Official posts and the feed');
  });

  it('links to the feed only while official publishing is on', () => {
    renderCard(makeOrg({ slug: 'acme', officialPublishing: { enabled: true, verifiedAt: new Date() } }));
    expect(screen.getByTestId('org-official-publishing-view-feed')).toHaveAttribute('href', '/o/acme');
    cleanup();
    renderCard(makeOrg({ slug: 'acme', officialPublishing: { enabled: false, verifiedAt: null } }));
    expect(screen.queryByTestId('org-official-publishing-view-feed')).not.toBeInTheDocument();
  });

  it('shows Off with the explanatory subtitle when never turned on', () => {
    renderCard(makeOrg());
    expect(screen.getByTestId('org-official-publishing-status')).toHaveTextContent('Off');
    expect(screen.getByTestId('org-official-publishing-subtitle')).toHaveTextContent(
      "Lets named members publish public posts under this organization's name, with a verified check."
    );
  });

  it('turns on with the address and a reason', async () => {
    setOrganizationOfficialPublishing.mockResolvedValue({
      slug: 'acme',
      officialPublishing: { enabled: true, verifiedAt: '2026-12-01T00:00:00.000Z' },
    });
    renderCard(makeOrg());
    type(' Acme ');
    fireEvent.click(screen.getByTestId('org-official-publishing-turn-on-btn'));
    expect(setOrganizationOfficialPublishing).not.toHaveBeenCalled();
    pickReason('org-official-publishing-on-dialog');
    fireEvent.click(screen.getByTestId('org-official-publishing-on-dialog-confirm-btn'));

    await waitFor(() =>
      expect(setOrganizationOfficialPublishing).toHaveBeenCalledWith(
        'org1',
        { enabled: true, slug: 'acme' },
        'Verified team'
      )
    );
    await waitFor(() => expect(screen.getByTestId('org-official-publishing-status')).toHaveTextContent('On'));
    expect(screen.getByTestId('org-official-publishing-subtitle')).toHaveTextContent(/^Verified .+\.$/);
  });

  it('disables Turn on for an invalid address', () => {
    renderCard(makeOrg());
    expect(screen.getByTestId('org-official-publishing-turn-on-btn')).toBeDisabled();
    type('a_b');
    expect(screen.getByTestId('org-official-publishing-turn-on-btn')).toBeDisabled();
    type('acme');
    expect(screen.getByTestId('org-official-publishing-turn-on-btn')).not.toBeDisabled();
  });

  it('shows a taken or reserved address error under the field and stays off', async () => {
    setOrganizationOfficialPublishing.mockRejectedValue(
      new Error('That address is already used by another organization.')
    );
    renderCard(makeOrg());
    type('acme');
    fireEvent.click(screen.getByTestId('org-official-publishing-turn-on-btn'));
    pickReason('org-official-publishing-on-dialog');
    fireEvent.click(screen.getByTestId('org-official-publishing-on-dialog-confirm-btn'));

    await waitFor(() =>
      expect(screen.getByTestId('org-official-publishing-slug-helper')).toHaveTextContent(
        'That address is already used by another organization.'
      )
    );
    expect(screen.getByTestId('org-official-publishing-status')).toHaveTextContent('Off');
  });

  it('disables the address while on and explains why', () => {
    renderCard(makeOrg({ slug: 'acme', officialPublishing: { enabled: true, verifiedAt: new Date() } }));
    expect(slugInput()).toBeDisabled();
    expect(slugInput().value).toBe('acme');
    expect(screen.getByTestId('org-official-publishing-slug-helper')).toHaveTextContent(
      'Turn off official publishing to change the address.'
    );
  });

  it('turns off with a reason and keeps the address', async () => {
    setOrganizationOfficialPublishing.mockResolvedValue({
      slug: 'acme',
      officialPublishing: { enabled: false, verifiedAt: null },
    });
    renderCard(makeOrg({ slug: 'acme', officialPublishing: { enabled: true, verifiedAt: new Date() } }));
    fireEvent.click(screen.getByTestId('org-official-publishing-turn-off-btn'));
    expect(screen.getByTestId('org-official-publishing-off-dialog')).toHaveTextContent(
      'Official posts and the feed stop loading for everyone.'
    );
    pickReason('org-official-publishing-off-dialog');
    fireEvent.click(screen.getByTestId('org-official-publishing-off-dialog-confirm-btn'));

    await waitFor(() =>
      expect(setOrganizationOfficialPublishing).toHaveBeenCalledWith('org1', { enabled: false }, 'Verified team')
    );
    await waitFor(() => expect(screen.getByTestId('org-official-publishing-status')).toHaveTextContent('Off'));
    expect(slugInput().value).toBe('acme');
  });

  it('disables everything without orgs:manage', () => {
    adminUser.current = NO_PERMISSION;
    renderCard(makeOrg());
    expect(slugInput()).toBeDisabled();
    expect(screen.getByTestId('org-official-publishing-turn-on-btn')).toBeDisabled();
  });
});
