import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FileRepairSummary } from '@bike4mind/common';
import { getThemeConfig } from '@client/app/utils/themes';
import FileRepairTab from './FileRepairTab';

const h = vi.hoisted(() => ({
  summary: {} as Record<string, unknown>,
  retry: vi.fn(),
  refetch: vi.fn(),
  success: vi.fn(),
  warning: vi.fn(),
  error: vi.fn(),
  currentUser: { isAdmin: true } as { isAdmin: boolean; adminPermissions?: string[] },
}));

vi.mock('@client/app/hooks/data/fileRepair', () => ({
  useFileRepairSummary: () => h.summary,
  useRetryFileRepairGroup: () => ({ mutateAsync: h.retry, isPending: false }),
}));
vi.mock('@client/app/contexts/UserContext', () => ({ useUser: () => ({ currentUser: h.currentUser }) }));
vi.mock('sonner', () => ({ toast: { success: h.success, warning: h.warning, error: h.error } }));

const appTheme = extendTheme({ ...getThemeConfig() });
const renderTab = () =>
  render(<FileRepairTab />, {
    wrapper: ({ children }) => <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>,
  });

const group = (over: Partial<FileRepairSummary['groups'][number]> = {}) => ({
  cause: 'database' as const,
  repairing: 12,
  gaveUp: 12,
  oldestAt: new Date(Date.now() - 3 * 86_400_000).toISOString(),
  ownerMustAct: false,
  retryAvailableAt: null,
  ...over,
});

const loaded = (groups = [group()], totals = { repairing: 12, readyToRetry: 12, waitingOnOwner: 0 }) => ({
  data: { groups, totals, checkedAt: new Date().toISOString() },
  isPending: false,
  isError: false,
  isFetching: false,
  refetch: h.refetch,
});

beforeEach(() => {
  h.retry.mockReset().mockResolvedValue({ retried: 24, failed: 0 });
  h.success.mockReset();
  h.warning.mockReset();
  h.error.mockReset();
  h.currentUser = { isAdmin: true };
  h.summary = loaded();
});

const openDialog = () => fireEvent.click(screen.getByTestId('file-repair-retry-database-btn'));
const confirm = () => {
  fireEvent.click(screen.getByTestId('file-repair-retry-dialog-reason-input-preset-0'));
  fireEvent.click(screen.getByTestId('file-repair-retry-dialog-confirm-btn'));
};

describe('FileRepairTab', () => {
  it('retries a group after a reason and reports the count', async () => {
    renderTab();
    openDialog();

    expect(screen.getByText('Retry 24 files with a database error?')).toBeInTheDocument();
    confirm();

    await waitFor(() => expect(h.success).toHaveBeenCalledWith('Retrying 24 files.'));
    expect(h.retry).toHaveBeenCalledWith({ cause: 'database', reason: 'Cause is fixed' });
  });

  it('puts each count in its own tile and column', () => {
    h.summary = loaded([group({ repairing: 5, gaveUp: 19 })], { repairing: 7, readyToRetry: 19, waitingOnOwner: 2 });
    renderTab();

    expect(screen.getAllByTestId('admin-stat-tile').map(tile => tile.textContent)).toEqual([
      'Repairing automatically7',
      'Ready to retry19',
      'Waiting on the owner2',
    ]);
    const cells = within(screen.getByTestId('file-repair-row-database')).getAllByRole('cell');
    expect(cells.slice(0, 4).map(cell => cell.textContent)).toEqual(['Database error', '5', '19', '3 days']);
  });

  it('keeps the dialog open when the retry does not start', async () => {
    h.retry.mockRejectedValue(new Error('429'));
    renderTab();
    openDialog();
    confirm();

    await waitFor(() =>
      expect(h.error).toHaveBeenCalledWith('The retry did not start. Try again.', { description: '429' })
    );
    expect(screen.getByTestId('file-repair-retry-dialog')).toBeInTheDocument();
  });

  it('shows the number of files that could not be queued', async () => {
    h.retry.mockResolvedValue({ retried: 23, failed: 1 });
    renderTab();
    openDialog();
    confirm();

    await waitFor(() => expect(h.warning).toHaveBeenCalledWith('Retrying 23 files. Could not queue 1 file.'));
  });

  it('updates an open confirmation as the group changes and blocks it if the group disappears', () => {
    const { rerender } = renderTab();
    openDialog();
    h.summary = loaded([group({ repairing: 0, gaveUp: 1 })]);
    rerender(<FileRepairTab />);

    expect(screen.getByText('Retry 1 file with a database error?')).toBeInTheDocument();

    h.summary = loaded([]);
    rerender(<FileRepairTab />);
    confirm();

    expect(screen.getByText('This group has no files to retry.')).toBeInTheDocument();
    expect(h.retry).not.toHaveBeenCalled();
  });

  it('says only the oldest 500 are retried for a larger group', () => {
    h.summary = loaded([group({ repairing: 0, gaveUp: 1240 })]);
    renderTab();
    openDialog();

    expect(screen.getByTestId('file-repair-retry-capped')).toHaveTextContent(
      'The oldest 500 of 1,240 files are retried now.'
    );
    expect(screen.getByTestId('file-repair-retry-dialog-confirm-btn')).toHaveTextContent('Retry 500 files');
  });

  it('gives an owner-only group no button', () => {
    h.summary = loaded([group({ cause: 'credits' as never, ownerMustAct: true })]);
    renderTab();

    expect(screen.getByText('Owner must act')).toBeInTheDocument();
    expect(screen.queryByText('Retry group')).not.toBeInTheDocument();
  });

  it('disables the button during the hourly limit and shows the wait', () => {
    h.summary = loaded([group({ retryAvailableAt: new Date(Date.now() + 42 * 60_000 - 1000).toISOString() })]);
    renderTab();

    expect(screen.getByTestId('file-repair-retry-database-btn')).toBeDisabled();
    expect(screen.getByText('Again in 42 min')).toBeInTheDocument();
  });

  it('disables the button without the retry permission and says why', () => {
    h.currentUser = { isAdmin: false, adminPermissions: ['support:read'] };
    renderTab();

    expect(screen.getByTestId('file-repair-retry-database-btn')).toBeDisabled();
    expect(screen.getByLabelText('Missing permission: files:repair or settings:manage')).toBeInTheDocument();
  });

  it('blocks an open confirmation once the retry permission is gone', () => {
    const { rerender } = renderTab();
    openDialog();
    h.currentUser = { isAdmin: false, adminPermissions: ['support:read'] };
    rerender(<FileRepairTab />);
    confirm();

    expect(within(screen.getByTestId('file-repair-retry-dialog')).getByText(/Missing permission/)).toBeInTheDocument();
    expect(h.retry).not.toHaveBeenCalled();
  });

  it.each([
    [0, 'No files need repair'],
    [3, 'Repairs are running'],
  ])('with no cause rows and %i repairing, says "%s"', (repairing, title) => {
    h.summary = loaded([], { repairing, readyToRetry: 0, waitingOnOwner: 0 });
    renderTab();

    expect(screen.getByText(title)).toBeInTheDocument();
  });

  it('offers a retry when the counts fail to load', () => {
    h.summary = { isPending: false, isError: true, isFetching: false, refetch: h.refetch };
    renderTab();

    expect(screen.getByText('File repair counts failed to load.')).toBeInTheDocument();
  });
});
