import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';

const h = vi.hoisted(() => ({
  status: 'success' as 'success' | 'pending' | 'error',
  impersonating: false,
}));

vi.mock('@client/app/hooks/data/dataLakes', () => ({
  useLakeDigestSubscriptions: () => ({
    data: h.status === 'success' ? [] : undefined,
    isSuccess: h.status === 'success',
  }),
  useSubscribeLakeDigest: () => ({ mutate: vi.fn() }),
  useUnsubscribeLakeDigest: () => ({ mutate: vi.fn() }),
}));
vi.mock('@client/app/hooks/useAccessToken', () => ({
  useAccessToken: (select: (s: { impersonating: boolean }) => unknown) => select({ impersonating: h.impersonating }),
}));

import LakeDigestMenu from './LakeDigestMenu';

const appTheme = extendTheme({ ...getThemeConfig() });
const TestWrapper = ({ children }: { children: React.ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

describe('LakeDigestMenu', () => {
  beforeEach(() => {
    h.status = 'success';
    h.impersonating = false;
  });

  it('renders the menu once the subscriptions have loaded', () => {
    const { queryByTestId } = render(<LakeDigestMenu lakeId="lake-a" lakeName="Harbour" />, { wrapper: TestWrapper });
    expect(queryByTestId('lake-page-more-menu')).toBeInTheDocument();
  });

  it.each(['pending', 'error'] as const)('renders nothing while the subscriptions are %s', status => {
    h.status = status;
    const { container } = render(<LakeDigestMenu lakeId="lake-a" lakeName="Harbour" />, { wrapper: TestWrapper });
    expect(container).toBeEmptyDOMElement();
  });

  it('renders nothing while impersonating', () => {
    h.impersonating = true;
    const { container } = render(<LakeDigestMenu lakeId="lake-a" lakeName="Harbour" />, { wrapper: TestWrapper });
    expect(container).toBeEmptyDOMElement();
  });
});
