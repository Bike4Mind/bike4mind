import type { ReactNode } from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import SenderInfoModal from './SenderInfoModal';

vi.mock('@client/app/components/ProfileModal/CommunityTabContent/AddFriendModal', () => ({
  default: () => null,
  useAddFriendModal: () => ({ openWithPrefill: vi.fn() }),
}));
vi.mock('@client/app/hooks/data/friends', () => ({
  useGetFriendshipByUserId: () => ({ data: undefined }),
}));

const appTheme = extendTheme({ ...getThemeConfig() });
const TestWrapper = ({ children }: { children: ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

describe('SenderInfoModal - dialog semantics', () => {
  it('exposes a modal dialog named after its visible title', () => {
    render(<SenderInfoModal open onClose={vi.fn()} sender={{ id: 'u2', name: 'Pat' }} />, { wrapper: TestWrapper });

    expect(screen.getByRole('dialog', { name: 'Profile' })).toHaveAttribute('aria-modal', 'true');
  });
});
