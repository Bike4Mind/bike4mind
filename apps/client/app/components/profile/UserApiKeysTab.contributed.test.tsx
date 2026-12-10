import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import UserApiKeysTab from './UserApiKeysTab';

const h = vi.hoisted(() => ({ entitlements: new Set<string>() }));

vi.mock('@bike4mind/server-utils/premium-generated/premiumApiKeyScopes.generated', () => ({
  premiumApiKeyScopes: [
    {
      value: 'acme:read',
      label: 'AcmeCo: Read',
      description: 'Read Acme data',
      endpoints: [],
      requiredEntitlement: 'acme:pro',
    },
    {
      value: 'acme:compute',
      label: 'AcmeCo: Compute',
      description: 'Run Acme jobs',
      endpoints: [],
      requiredEntitlement: 'acme:pro',
    },
    { value: 'big-widget:read', label: 'Read widgets', description: 'Read widgets', endpoints: [] },
  ],
}));
vi.mock('@client/app/hooks/data/callableFunctions', () => ({
  useCallableFunctionsEnabled: () => false,
}));
vi.mock('@client/app/hooks/data/productScopeAccess', () => ({
  useOverwatchAccess: () => false,
  useHearthEnabled: () => true,
  useApiKeyScopeEntitlements: () => ({ bypass: false, entitlements: h.entitlements }),
}));
vi.mock('@client/app/hooks/data/userApiKeys', () => ({
  useGetUserApiKeys: () => ({ data: [], isLoading: false, error: null, refetch: vi.fn() }),
  useCreateUserApiKey: () => ({ mutate: vi.fn(), isPending: false }),
  useRotateUserApiKey: () => ({ mutate: vi.fn(), isPending: false }),
  useRevokeUserApiKey: () => ({ mutate: vi.fn(), isPending: false }),
  useDeleteUserApiKey: () => ({ mutate: vi.fn(), isPending: false }),
  useBillingOrganizations: () => ({ data: [], isLoading: false }),
  useApiKeyEligibility: () => ({ data: { canCreate: true, message: null, refusedOrgIds: [] } }),
  useRotateCallbackSigningSecret: () => ({ mutate: vi.fn(), isPending: false }),
  useSetApiKeyMonthlySpendCap: () => ({ mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false }),
}));
vi.mock('@client/app/hooks/useCopyToClipboard', () => ({
  useCopyToClipboard: () => ({ copied: false, handleCopyToClipboard: vi.fn() }),
}));

const appTheme = extendTheme({ ...getThemeConfig() });
const tab = () => (
  <CssVarsProvider theme={appTheme}>
    <UserApiKeysTab />
  </CssVarsProvider>
);
const openModal = () => {
  const view = render(tab());
  fireEvent.click(screen.getByText('Create API Key'));
  return view;
};
const chipLabel = (value: string) =>
  screen.getByTestId(`api-key-scope-${value}`).querySelector('button')!.getAttribute('aria-label');

describe('UserApiKeysTab - contributed scopes', () => {
  beforeEach(() => {
    h.entitlements = new Set<string>();
  });

  it('groups contributed rows under the product named in their label', () => {
    h.entitlements = new Set(['acme:pro']);
    openModal();
    expect(chipLabel('acme:read')).toBe('AcmeCo: Read');
    expect(chipLabel('acme:compute')).toBe('AcmeCo: Compute');
  });

  it('falls back to the humanized resource when the label names no product', () => {
    openModal();
    expect(chipLabel('big-widget:read')).toBe('Big Widget: Read');
  });

  it('shows gated contributed rows once the entitlements load', () => {
    const view = openModal();
    expect(screen.queryByTestId('api-key-scope-acme:read')).toBeNull();

    h.entitlements = new Set(['acme:pro']);
    view.rerender(tab());
    expect(screen.getByTestId('api-key-scope-acme:read')).toBeInTheDocument();
    expect(screen.getByTestId('api-key-scope-acme:compute')).toBeInTheDocument();
  });
});
