import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { AxiosError } from 'axios';
import { getThemeConfig } from '@client/app/utils/themes';
import { PlatformLakeSection } from './PlatformLakeSection';

const h = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), del: vi.fn() }));
const userState = vi.hoisted(() => ({ isAdmin: true }));

vi.mock('@client/app/contexts/UserContext', () => ({
  useUser: (selector: (state: typeof userState) => unknown) => selector(userState),
}));
vi.mock('@client/app/contexts/ApiContext', () => ({
  api: { get: h.get, post: h.post, put: h.put, delete: h.del },
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));

const appTheme = extendTheme({ ...getThemeConfig() });

const PERSONAL = { id: 'lake-1', name: 'Mine', isPublic: false, viewer: { isOwn: true } };
const PLATFORM = {
  id: 'lake-1',
  name: 'Mine',
  ownerKind: 'platform',
  isPublic: false,
  requiredUserTag: 'staff',
  researchBudgetMonthlyUsd: 25,
  viewer: { isOwn: false },
};

const refusal = (message: string) =>
  new AxiosError('Request failed with status code 400', 'ERR_BAD_REQUEST', undefined, undefined, {
    status: 400,
    statusText: 'Bad Request',
    headers: {},
    config: {} as never,
    data: { error: message },
  });

const renderSection = (lake: object) => {
  h.get.mockResolvedValue({ data: lake });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>
      <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
    </QueryClientProvider>
  );
  return render(<PlatformLakeSection lakeId="lake-1" />, { wrapper: Wrapper });
};

const id = (s: string) => `lake-settings-platform-${s}`;

describe('PlatformLakeSection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    userState.isAdmin = true;
    h.post.mockResolvedValue({ data: {} });
    h.put.mockResolvedValue({ data: {} });
  });

  it('shows a non-admin nothing and makes no request', () => {
    userState.isAdmin = false;
    renderSection(PERSONAL);
    expect(screen.queryByTestId(id('section'))).toBeNull();
    expect(h.get).not.toHaveBeenCalled();
  });

  it('offers transfer, and only transfer, on a personal lake the admin owns', async () => {
    renderSection(PERSONAL);
    expect(await screen.findByTestId(id('transfer-btn'))).toBeInTheDocument();
    expect(screen.queryByTestId(id('release-btn'))).toBeNull();
    expect(screen.queryByTestId(id('access-save-btn'))).toBeNull();
    expect(screen.queryByTestId(id('budget-save-btn'))).toBeNull();
  });

  it('hides transfer on a lake the admin does not own and on an organization lake', async () => {
    const { unmount } = renderSection({ ...PERSONAL, viewer: { isOwn: false } });
    await waitFor(() => expect(h.get).toHaveBeenCalled());
    expect(screen.queryByTestId(id('section'))).toBeNull();
    unmount();
    renderSection({ ...PERSONAL, organizationId: 'org-1' });
    await waitFor(() => expect(h.get).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId(id('section'))).toBeNull();
  });

  it('shows the platform controls and no transfer on a platform lake', async () => {
    renderSection(PLATFORM);
    expect(await screen.findByTestId(id('release-btn'))).toBeInTheDocument();
    expect(screen.queryByTestId(id('transfer-btn'))).toBeNull();
    expect(screen.getByTestId(id('release-state'))).toHaveTextContent('Private');
  });

  it('confirms before transferring and sends the optional budget', async () => {
    const user = userEvent.setup();
    renderSection(PERSONAL);
    await user.click(await screen.findByTestId(id('transfer-btn')));
    expect(screen.getByTestId(id('transfer-dialog'))).toHaveTextContent(/become a curator/);
    expect(screen.getByTestId(id('transfer-dialog'))).toHaveTextContent(/cannot be undone from this screen/);
    expect(h.post).not.toHaveBeenCalled();
    await user.click(screen.getByTestId(id('transfer-budget-input')));
    await user.paste('40');
    await user.click(screen.getByTestId(id('transfer-confirm-btn')));
    await waitFor(() => expect(h.post).toHaveBeenCalledWith('/api/data-lakes/lake-1/platform', { budgetUsd: 40 }));
  });

  it('transfers with an empty body when no budget is given', async () => {
    const user = userEvent.setup();
    renderSection(PERSONAL);
    await user.click(await screen.findByTestId(id('transfer-btn')));
    await user.click(screen.getByTestId(id('transfer-confirm-btn')));
    await waitFor(() => expect(h.post).toHaveBeenCalledWith('/api/data-lakes/lake-1/platform', {}));
  });

  it('shows the server refusal verbatim and keeps the dialog open', async () => {
    const message = 'Remove these files first: a.pdf (uploaded by someone else)';
    h.post.mockRejectedValue(refusal(message));
    const user = userEvent.setup();
    renderSection(PERSONAL);
    await user.click(await screen.findByTestId(id('transfer-btn')));
    await user.click(screen.getByTestId(id('transfer-confirm-btn')));
    expect(await screen.findByTestId(id('transfer-error'))).toHaveTextContent(message);
    expect(screen.getByTestId(id('transfer-dialog'))).toBeInTheDocument();
  });

  it('releases through a confirm', async () => {
    const user = userEvent.setup();
    renderSection(PLATFORM);
    await user.click(await screen.findByTestId(id('release-btn')));
    expect(h.post).not.toHaveBeenCalled();
    await user.click(screen.getByTestId(id('release-confirm-btn')));
    await waitFor(() => expect(h.post).toHaveBeenCalledWith('/api/data-lakes/lake-1/release', { released: true }));
  });

  it('pulls a released lake back and shows the release date', async () => {
    const user = userEvent.setup();
    renderSection({ ...PLATFORM, releasedAt: '2026-03-04T12:00:00.000Z' });
    expect(await screen.findByTestId(id('release-state'))).toHaveTextContent(/Released on/);
    await user.click(screen.getByTestId(id('pullback-btn')));
    await user.click(screen.getByTestId(id('release-confirm-btn')));
    await waitFor(() => expect(h.post).toHaveBeenCalledWith('/api/data-lakes/lake-1/release', { released: false }));
  });

  it('shows a release refusal in the dialog', async () => {
    h.post.mockRejectedValue(refusal('Only a draft or active lake can be released'));
    const user = userEvent.setup();
    renderSection(PLATFORM);
    await user.click(await screen.findByTestId(id('release-btn')));
    await user.click(screen.getByTestId(id('release-confirm-btn')));
    expect(await screen.findByTestId(id('release-error'))).toHaveTextContent(
      'Only a draft or active lake can be released'
    );
  });

  it('saves read access with the edited gate and clears blanks to null', async () => {
    const user = userEvent.setup();
    renderSection(PLATFORM);
    const save = await screen.findByTestId(id('access-save-btn'));
    expect(save).toBeDisabled();
    await user.click(screen.getByTestId(id('access-entitlement-input')));
    await user.paste('product:pro');
    await user.clear(screen.getByTestId(id('access-usertag-input')));
    await user.click(save);
    await waitFor(() =>
      expect(h.post).toHaveBeenCalledWith('/api/data-lakes/lake-1/platform-access', {
        isPublic: false,
        requiredUserTag: null,
        requiredEntitlement: 'product:pro',
      })
    );
  });

  it('sends the public toggle and shows the access refusal', async () => {
    h.post.mockRejectedValue(refusal('A lake with an access gate cannot be public'));
    const user = userEvent.setup();
    renderSection(PLATFORM);
    await user.click(await screen.findByTestId(id('access-public-toggle')));
    await user.click(screen.getByTestId(id('access-save-btn')));
    await waitFor(() =>
      expect(h.post).toHaveBeenCalledWith('/api/data-lakes/lake-1/platform-access', {
        isPublic: true,
        requiredUserTag: 'staff',
        requiredEntitlement: null,
      })
    );
    expect(await screen.findByTestId(id('access-error'))).toHaveTextContent(
      'A lake with an access gate cannot be public'
    );
  });

  it('saves the budget, and an empty field sends null', async () => {
    const user = userEvent.setup();
    renderSection(PLATFORM);
    const input = await screen.findByTestId(id('budget-input'));
    await waitFor(() => expect(input).toHaveValue(25));
    await user.clear(input);
    await user.click(screen.getByTestId(id('budget-save-btn')));
    await waitFor(() =>
      expect(h.put).toHaveBeenCalledWith('/api/data-lakes/lake-1/platform-budget', { researchBudgetMonthlyUsd: null })
    );
    await user.click(input);
    await user.paste('50');
    await user.click(screen.getByTestId(id('budget-save-btn')));
    await waitFor(() =>
      expect(h.put).toHaveBeenLastCalledWith('/api/data-lakes/lake-1/platform-budget', { researchBudgetMonthlyUsd: 50 })
    );
  });

  it('shows a budget refusal', async () => {
    h.put.mockRejectedValue(refusal('Budget must be zero or more'));
    const user = userEvent.setup();
    renderSection(PLATFORM);
    await user.click(await screen.findByTestId(id('budget-save-btn')));
    expect(await screen.findByTestId(id('budget-error'))).toHaveTextContent('Budget must be zero or more');
  });
});
