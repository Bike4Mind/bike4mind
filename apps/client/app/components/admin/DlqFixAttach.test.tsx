import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getThemeConfig } from '@client/app/utils/themes';
import { DlqFixAttach } from './DlqFixAttach';

const h = vi.hoisted(() => ({ post: vi.fn(), success: vi.fn(), error: vi.fn() }));
vi.mock('@client/app/contexts/ApiContext', () => ({ api: { post: h.post } }));
vi.mock('./shared/MissingPermission', () => ({
  AdminPermissionAction: ({ children }: { children: (disabled: boolean) => React.ReactNode }) => children(false),
}));
vi.mock('sonner', () => ({ toast: { success: h.success, error: h.error } }));
const theme = extendTheme({ ...getThemeConfig() });

const setup = () =>
  render(
    <CssVarsProvider theme={theme}>
      <QueryClientProvider client={new QueryClient()}>
        <DlqFixAttach queueLabel="q" messageId="m1" />
      </QueryClientProvider>
    </CssVarsProvider>
  );

describe('DlqFixAttach', () => {
  beforeEach(() => vi.clearAllMocks());
  it('posts the PR URL for the message and reports verification', async () => {
    h.post.mockResolvedValue({ data: { fixVerification: 'verified' } });
    setup();
    fireEvent.click(screen.getByTestId('dlq-fix-open-btn-m1'));
    expect(screen.getByTestId('dlq-fix-save-btn-m1')).toBeDisabled();
    fireEvent.change(screen.getByTestId('dlq-fix-url-m1'), {
      target: { value: 'https://github.com/o/r/pull/7' },
    });
    fireEvent.click(screen.getByTestId('dlq-fix-save-btn-m1'));
    await waitFor(() =>
      expect(h.post).toHaveBeenCalledWith('/api/admin/dlq/fix', {
        queue: 'q',
        message: 'm1',
        prUrl: 'https://github.com/o/r/pull/7',
      })
    );
    await waitFor(() => expect(h.success).toHaveBeenCalledWith(expect.stringContaining('verified')));
    expect(screen.getByTestId('dlq-fix-open-btn-m1')).toBeInTheDocument();
  });
  it('keeps the form open and shows the server error', async () => {
    h.post.mockRejectedValue(new Error('Only a recorded bug can take a fix PR'));
    setup();
    fireEvent.click(screen.getByTestId('dlq-fix-open-btn-m1'));
    fireEvent.change(screen.getByTestId('dlq-fix-url-m1'), { target: { value: 'https://github.com/o/r/pull/7' } });
    fireEvent.click(screen.getByTestId('dlq-fix-save-btn-m1'));
    await waitFor(() => expect(h.error).toHaveBeenCalledWith('Only a recorded bug can take a fix PR'));
    expect(screen.getByTestId('dlq-fix-url-m1')).toBeInTheDocument();
  });
});
