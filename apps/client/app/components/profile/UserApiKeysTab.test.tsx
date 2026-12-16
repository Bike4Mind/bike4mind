import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, within, waitFor } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import { ApiKeyScope } from '@bike4mind/common';
import type {
  CreateUserApiKeyResponse,
  RotateCallbackSigningSecretResponse,
  RotateUserApiKeyResponse,
} from '@client/app/hooks/data/userApiKeys';
import UserApiKeysTab, { keyTestPath } from './UserApiKeysTab';

/**
 * The revoked-key hygiene half of the table: revoked rows are hidden behind a
 * default-off toggle, and delete is reachable only once a key is revoked (the
 * UI half of the delete route's revoked-only rule).
 */

const activeKey = {
  id: 'key-1',
  name: 'CI key',
  scopes: [ApiKeyScope.AI_CHAT],
  status: 'active',
  keyPrefix: 'b4m_live_abc',
  createdAt: new Date('2026-01-01'),
};
const revokedKey = {
  id: 'key-2',
  name: 'Old CI key',
  scopes: [ApiKeyScope.AI_CHAT],
  status: 'disabled',
  keyPrefix: 'b4m_live_xyz',
  createdAt: new Date('2026-01-02'),
  revokedAt: new Date('2026-02-01'),
};
const keyWithSigningSecret = {
  id: 'key-3',
  name: 'Webhook key',
  scopes: [ApiKeyScope.AI_CHAT],
  status: 'active',
  keyPrefix: 'b4m_live_def',
  createdAt: new Date('2026-01-03'),
  callbackSigningSecretCreatedAt: new Date('2026-02-15'),
};

const h = vi.hoisted(() => ({
  keys: [] as Record<string, unknown>[],
  deleteMutate: vi.fn(),
  revokeMutate: vi.fn(),
  createResult: { key: 'b4m_live_newkey123' } as Partial<CreateUserApiKeyResponse>,
  createMutate: vi.fn(),
  rotateResult: {
    id: 'key-1',
    name: 'CI key',
    keyPrefix: 'b4m_live_abc',
    key: 'b4m_live_rotated456',
  } as RotateUserApiKeyResponse,
  signingSecretMutate: vi.fn(),
  signingSecretResult: {
    id: 'key-1',
    name: 'CI key',
    callbackSigningSecret: 'whsec_rotated999',
    callbackSigningSecretCreatedAt: new Date('2026-03-01'),
  } as RotateCallbackSigningSecretResponse,
  hasOverwatchAccess: true,
  scopeBypass: false,
  eligibility: { canCreate: true, message: null, refusedOrgIds: [] } as {
    canCreate: boolean;
    message: string | null;
    refusedOrgIds: string[];
  },
  billingOrgs: [] as { id: string; name: string }[],
  functionsEnabled: false,
}));

vi.mock('@client/app/hooks/data/callableFunctions', () => ({
  useCallableFunctionsEnabled: () => h.functionsEnabled,
}));
vi.mock('@client/app/hooks/data/productScopeAccess', () => ({
  useOverwatchAccess: () => h.hasOverwatchAccess,
  useHearthEnabled: () => true,
  useApiKeyScopeEntitlements: () => ({ bypass: h.scopeBypass, entitlements: new Set<string>() }),
}));

vi.mock('@client/app/hooks/data/userApiKeys', () => ({
  useGetUserApiKeys: () => ({ data: h.keys, isLoading: false, error: null, refetch: vi.fn() }),
  useCreateUserApiKey: ({ onSuccess }: { onSuccess?: (result: Partial<CreateUserApiKeyResponse>) => void } = {}) => ({
    mutate: (data: unknown) => {
      h.createMutate(data);
      onSuccess?.(h.createResult);
    },
    isPending: false,
  }),
  useRotateUserApiKey: ({ onSuccess }: { onSuccess?: (result: RotateUserApiKeyResponse) => void } = {}) => ({
    mutate: () => onSuccess?.(h.rotateResult),
    isPending: false,
  }),
  useRevokeUserApiKey: () => ({ mutate: h.revokeMutate, isPending: false }),
  useDeleteUserApiKey: () => ({ mutate: h.deleteMutate, isPending: false }),
  useSetApiKeyMonthlySpendCap: () => ({ mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false }),
  useBillingOrganizations: () => ({ data: h.billingOrgs, isLoading: false }),
  useApiKeyEligibility: () => ({ data: h.eligibility }),
  useRotateCallbackSigningSecret: ({
    onSuccess,
  }: { onSuccess?: (result: RotateCallbackSigningSecretResponse) => void } = {}) => ({
    mutate: (keyId: string) => {
      h.signingSecretMutate(keyId);
      onSuccess?.(h.signingSecretResult);
    },
    isPending: false,
  }),
}));

vi.mock('@client/app/hooks/useCopyToClipboard', () => ({
  useCopyToClipboard: () => ({ copied: false, handleCopyToClipboard: vi.fn() }),
}));

const appTheme = extendTheme({ ...getThemeConfig() });
const renderTab = () =>
  render(
    <CssVarsProvider theme={appTheme}>
      <UserApiKeysTab />
    </CssVarsProvider>
  );

describe('UserApiKeysTab - revoked keys', () => {
  beforeEach(() => {
    h.keys = [];
    h.deleteMutate.mockClear();
    h.createResult = { key: 'b4m_live_newkey123' };
    h.signingSecretMutate.mockClear();
  });

  it('hides revoked rows by default and counts them on the toggle', () => {
    h.keys = [activeKey, revokedKey];
    renderTab();

    expect(screen.getByText('CI key')).toBeInTheDocument();
    expect(screen.queryByText('Old CI key')).not.toBeInTheDocument();
    expect(screen.getByText('Show revoked (1)')).toBeInTheDocument();
  });

  it('reveals revoked rows when the toggle is turned on', () => {
    h.keys = [activeKey, revokedKey];
    renderTab();

    fireEvent.click(screen.getByTestId('api-keys-show-revoked'));

    expect(screen.getByText('Old CI key')).toBeInTheDocument();
    expect(screen.getByText('Revoked')).toBeInTheDocument();
  });

  it('offers no toggle when nothing is revoked', () => {
    h.keys = [activeKey];
    renderTab();

    expect(screen.queryByTestId('api-keys-show-revoked')).not.toBeInTheDocument();
  });

  // Hiding every row would otherwise read as "you have no keys", which is the
  // one thing the empty state must not say while keys still exist.
  it('explains an all-revoked list instead of rendering an empty table', () => {
    h.keys = [revokedKey];
    renderTab();

    expect(screen.getByTestId('api-keys-all-revoked')).toBeInTheDocument();
    expect(screen.queryByText('Old CI key')).not.toBeInTheDocument();
    expect(screen.getByTestId('api-keys-show-revoked')).toBeInTheDocument();
  });

  it('keeps delete disabled for an active key', () => {
    h.keys = [activeKey];
    renderTab();

    expect(screen.getByTestId('api-key-delete-key-1')).toBeDisabled();
  });

  it('deletes a revoked key only after the confirmation is accepted', () => {
    h.keys = [activeKey, revokedKey];
    renderTab();
    fireEvent.click(screen.getByTestId('api-keys-show-revoked'));

    fireEvent.click(screen.getByTestId('api-key-delete-key-2'));
    expect(h.deleteMutate).not.toHaveBeenCalled();
    // The dialog names the key, so a mis-wired row can't confirm the wrong one.
    expect(screen.getByTestId('confirmation-dialog')).toHaveTextContent('Old CI key');

    fireEvent.click(screen.getByTestId('confirmation-confirm-btn'));
    expect(h.deleteMutate).toHaveBeenCalledWith('key-2');
  });

  it('revokes a key only after the confirmation is accepted', () => {
    h.revokeMutate.mockClear();
    h.keys = [activeKey];
    renderTab();

    fireEvent.click(screen.getByTestId('api-key-revoke-key-1'));
    expect(h.revokeMutate).not.toHaveBeenCalled();
    expect(screen.getByTestId('confirmation-dialog')).toHaveTextContent('CI key');

    fireEvent.click(screen.getByTestId('confirmation-confirm-btn'));
    expect(h.revokeMutate).toHaveBeenCalledWith({ keyId: 'key-1', reason: 'Revoked by user' });
  });
});

describe('UserApiKeysTab - legacy keys', () => {
  const endsAt = '2027-04-01T12:00:00.000Z';
  const legacyKey = { ...activeKey, legacy: true, legacyEndsAt: endsAt };
  const newerKey = { ...activeKey, id: 'key-3', name: 'Scoped key', legacy: false, legacyEndsAt: null };

  beforeEach(() => {
    h.keys = [];
  });

  it('badges a legacy key with its end date and explains how to replace it, but not a newer key', () => {
    h.keys = [legacyKey, newerKey];
    renderTab();

    expect(screen.getByTestId('api-key-legacy-badge-key-1')).toHaveTextContent('Legacy until Apr 1, 2027');
    expect(screen.queryByTestId('api-key-legacy-badge-key-3')).not.toBeInTheDocument();
    expect(screen.getByTestId('api-keys-legacy-alert')).toHaveTextContent(/Create a new key with the scopes/);
    expect(screen.getByTestId('api-keys-legacy-alert')).toHaveTextContent(/rotating a legacy key keeps it legacy/);
  });

  it('shows no badge while no end date is set, so every older key is not flagged without a date', () => {
    h.keys = [{ ...legacyKey, legacyEndsAt: null }];
    renderTab();

    expect(screen.queryByTestId('api-key-legacy-badge-key-1')).not.toBeInTheDocument();
    expect(screen.queryByTestId('api-keys-legacy-alert')).not.toBeInTheDocument();
  });
});

describe('keyTestPath', () => {
  it('prefers /api/v1/me, falls back to a read the key holds, and gives up on write-only keys', () => {
    expect(keyTestPath([ApiKeyScope.ME_READ, ApiKeyScope.READ_FILES])).toBe('/api/v1/me');
    expect(keyTestPath([ApiKeyScope.AI_CHAT])).toBe('/api/v1/credits');
    expect(keyTestPath([ApiKeyScope.READ_PROJECTS])).toBe('/api/v1/projects');
    expect(keyTestPath([ApiKeyScope.WRITE_FILES])).toBeUndefined();
    expect(keyTestPath([ApiKeyScope.FUNCTIONS_INVOKE])).toBe('/api/v1/functions');
  });
});

describe('UserApiKeysTab - Functions access level', () => {
  beforeEach(() => {
    h.keys = [activeKey];
    h.functionsEnabled = true;
    h.createMutate.mockClear();
  });
  afterEach(() => {
    h.functionsEnabled = false;
  });

  const openModal = () => {
    renderTab();
    fireEvent.click(screen.getByText('Create API Key'));
  };
  const functionsChip = () => screen.getByTestId('api-key-preset-functions').querySelector('button')!;

  it('is not offered while callable functions are off', () => {
    h.functionsEnabled = false;
    openModal();
    expect(screen.queryByTestId('api-key-preset-functions')).toBeNull();
  });

  it('mints a key holding functions:invoke and nothing else, and hides the other permissions', () => {
    openModal();
    fireEvent.click(functionsChip());
    expect(functionsChip()).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('api-key-functions-summary')).toBeTruthy();
    expect(screen.queryByTestId(`api-key-scope-${ApiKeyScope.READ_FILES}`)).toBeNull();
    expect(screen.queryByText('Custom')).toBeNull();

    fireEvent.change(screen.getByTestId('api-key-name-input').querySelector('input')!, {
      target: { value: 'Functions key' },
    });
    fireEvent.click(screen.getByTestId('api-key-create-btn'));
    expect((h.createMutate.mock.calls[0][0] as { scopes: ApiKeyScope[] }).scopes).toEqual([
      ApiKeyScope.FUNCTIONS_INVOKE,
    ]);
  });

  it('returns to the scope list when another access level is chosen', () => {
    openModal();
    fireEvent.click(functionsChip());
    fireEvent.click(screen.getByTestId('api-key-preset-read').querySelector('button')!);
    expect(functionsChip()).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByTestId(`api-key-scope-${ApiKeyScope.READ_FILES}`)).toBeTruthy();
  });

  it('keeps the Functions selection when the offered scopes change after it was picked', () => {
    h.hasOverwatchAccess = true;
    try {
      const view = renderTab();
      fireEvent.click(screen.getByText('Create API Key'));
      fireEvent.click(functionsChip());
      h.hasOverwatchAccess = false;
      view.rerender(
        <CssVarsProvider theme={appTheme}>
          <UserApiKeysTab />
        </CssVarsProvider>
      );
      expect(functionsChip()).toHaveAttribute('aria-pressed', 'true');

      fireEvent.change(screen.getByTestId('api-key-name-input').querySelector('input')!, {
        target: { value: 'Functions key' },
      });
      fireEvent.click(screen.getByTestId('api-key-create-btn'));
      expect((h.createMutate.mock.calls[0][0] as { scopes: ApiKeyScope[] }).scopes).toEqual([
        ApiKeyScope.FUNCTIONS_INVOKE,
      ]);
    } finally {
      h.hasOverwatchAccess = true;
    }
  });
});

describe('UserApiKeysTab - key table scopes', () => {
  it('shows the full scope so keys with different read scopes stay distinguishable', () => {
    h.keys = [{ ...activeKey, scopes: [ApiKeyScope.SKILLS_READ, ApiKeyScope.READ_NOTEBOOKS] }];
    renderTab();
    expect(screen.getByText('skills:read')).toBeTruthy();
    expect(screen.getByText('notebooks:read')).toBeTruthy();
  });
});

describe('UserApiKeysTab - scope chip state', () => {
  beforeEach(() => {
    h.keys = [activeKey];
  });

  it('exposes each scope and preset chip as a toggle button with aria-pressed', () => {
    renderTab();
    fireEvent.click(screen.getByText('Create API Key'));

    const readFiles = screen.getByTestId(`api-key-scope-${ApiKeyScope.READ_FILES}`).querySelector('button')!;
    const writeFiles = screen.getByTestId(`api-key-scope-${ApiKeyScope.WRITE_FILES}`).querySelector('button')!;
    expect(readFiles).toHaveAttribute('aria-pressed', 'true');
    expect(writeFiles).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByTestId('api-key-preset-read').querySelector('button')).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(writeFiles);
    expect(writeFiles).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('api-key-preset-read').querySelector('button')).toHaveAttribute('aria-pressed', 'false');
  });
});

/**
 * The callback signing secret half of the table: per-key create/rotate action,
 * plus the one-time reveal shown after minting a key or its signing secret.
 */
describe('UserApiKeysTab - callback signing secret', () => {
  beforeEach(() => {
    h.keys = [];
    h.deleteMutate.mockClear();
    h.createResult = { key: 'b4m_live_newkey123' };
    h.signingSecretMutate.mockClear();
  });

  it('shows the signing secret in the one-time display after creating a key', () => {
    h.createResult = { key: 'b4m_live_newkey123', callbackSigningSecret: 'whsec_fresh123' };
    h.keys = [activeKey];
    renderTab();

    fireEvent.click(screen.getByText('Create API Key'));
    fireEvent.change(screen.getByTestId('api-key-name-input').querySelector('input')!, {
      target: { value: 'New key' },
    });
    fireEvent.click(screen.getByTestId('api-key-create-btn'));

    expect(screen.getByText('Callback Signing Secret')).toBeInTheDocument();
    expect(screen.getByText(/X-Webhook-Signature-256/)).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('project-api-keys-created-signing-secret-visibility-btn'));
    expect(screen.getByDisplayValue('whsec_fresh123')).toBeInTheDocument();
  });

  it('lets the key created dialog scroll so its actions stay reachable on a short window', () => {
    h.createResult = { key: 'b4m_live_newkey123', callbackSigningSecret: 'whsec_fresh123' };
    h.keys = [activeKey];
    renderTab();

    fireEvent.click(screen.getByText('Create API Key'));
    fireEvent.change(screen.getByTestId('api-key-name-input').querySelector('input')!, {
      target: { value: 'New key' },
    });
    fireEvent.click(screen.getByTestId('api-key-create-btn'));

    expect(screen.getByTestId('api-key-created-dialog')).toHaveStyle({ overflowY: 'auto' });
  });

  it('shows a test snippet for an endpoint the new key can call, at this origin, without repeating the key', () => {
    h.createResult = { key: 'b4m_live_newkey123', scopes: [ApiKeyScope.READ_FILES, ApiKeyScope.ME_READ] };
    h.keys = [activeKey];
    renderTab();

    fireEvent.click(screen.getByText('Create API Key'));
    fireEvent.change(screen.getByTestId('api-key-name-input').querySelector('input')!, {
      target: { value: 'New key' },
    });
    fireEvent.click(screen.getByTestId('api-key-create-btn'));

    const snippet = screen.getByTestId('api-key-created-snippet').textContent!;
    expect(snippet).toContain(`${window.location.origin}/api/v1/me`);
    expect(snippet).toContain('-H "Authorization: Bearer $B4M_API_KEY"');
    expect(snippet).not.toContain('/api/chat');
    expect(snippet).not.toContain('X-API-Key');
    expect(snippet).not.toContain('b4m_live_newkey123');
  });

  it('omits the test snippet when no scope of the key opens a read endpoint', () => {
    h.createResult = { key: 'b4m_live_newkey123', scopes: [ApiKeyScope.WRITE_FILES] };
    h.keys = [activeKey];
    renderTab();

    fireEvent.click(screen.getByText('Create API Key'));
    fireEvent.change(screen.getByTestId('api-key-name-input').querySelector('input')!, {
      target: { value: 'New key' },
    });
    fireEvent.click(screen.getByTestId('api-key-create-btn'));

    expect(screen.queryByTestId('api-key-created-snippet')).toBeNull();
  });

  it('does not render a signing secret block when the create response lacks one', () => {
    h.createResult = { key: 'b4m_live_newkey123' };
    h.keys = [activeKey];
    renderTab();

    fireEvent.click(screen.getByText('Create API Key'));
    fireEvent.change(screen.getByTestId('api-key-name-input').querySelector('input')!, {
      target: { value: 'New key' },
    });
    fireEvent.click(screen.getByTestId('api-key-create-btn'));

    expect(screen.queryByText('Callback Signing Secret')).not.toBeInTheDocument();
  });

  it('offers "Create signing secret" for a key without one and "Rotate signing secret" for a key with one', () => {
    h.keys = [activeKey, keyWithSigningSecret];
    renderTab();

    expect(screen.getByTestId('api-key-signing-secret-action-key-1')).toHaveTextContent('Create signing secret');
    expect(screen.getByTestId('api-key-signing-secret-action-key-3')).toHaveTextContent('Rotate signing secret');
    expect(screen.getByTestId('api-key-signing-secret-status-key-1')).toHaveTextContent('No signing secret');
    expect(screen.getByTestId('api-key-signing-secret-status-key-3')).toHaveTextContent('Signing secret: created');
  });

  it('mints a signing secret immediately and shows it once for a key without one', () => {
    h.keys = [activeKey];
    renderTab();

    fireEvent.click(screen.getByTestId('api-key-signing-secret-action-key-1'));

    expect(h.signingSecretMutate).toHaveBeenCalledWith('key-1');
    expect(screen.getByText('Signing secret ready for CI key')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('project-api-keys-signing-secret-visibility-btn'));
    expect(screen.getByDisplayValue('whsec_rotated999')).toBeInTheDocument();
  });

  it('lets the signing secret dialog scroll so its Done button stays reachable on a short window', () => {
    h.keys = [activeKey];
    renderTab();

    fireEvent.click(screen.getByTestId('api-key-signing-secret-action-key-1'));

    expect(screen.getByTestId('api-key-signing-secret-dialog')).toHaveStyle({ overflowY: 'auto' });
  });

  it('requires confirmation before rotating an existing signing secret', () => {
    h.keys = [keyWithSigningSecret];
    renderTab();

    fireEvent.click(screen.getByTestId('api-key-signing-secret-action-key-3'));
    expect(h.signingSecretMutate).not.toHaveBeenCalled();
    expect(screen.getByTestId('confirmation-dialog')).toHaveTextContent('Webhook key');

    fireEvent.click(screen.getByTestId('confirmation-confirm-btn'));
    expect(h.signingSecretMutate).toHaveBeenCalledWith('key-3');
  });
});

describe('UserApiKeysTab - API docs links', () => {
  // Relative on purpose: each deployment (preview, self-host) serves its own spec.
  const expectSameOriginDocsLink = (element: HTMLElement) => {
    expect(element).toHaveAttribute('href', '/api/v1/docs');
    expect(element).toHaveAttribute('target', '_blank');
    expect(element.getAttribute('rel')).toContain('noopener');
  };

  beforeEach(() => {
    h.keys = [activeKey];
  });

  it('links the header API Docs button to the same-origin docs', () => {
    renderTab();

    expectSameOriginDocsLink(screen.getByTestId('api-keys-open-docs-btn'));
  });

  it('links the API Documentation tab to the same-origin docs', () => {
    renderTab();
    fireEvent.click(screen.getByText('API Documentation'));

    expectSameOriginDocsLink(screen.getByTestId('api-keys-docs-reference-link'));
  });
});

describe('UserApiKeysTab - product scopes', () => {
  const PREMIUM = [ApiKeyScope.OVERWATCH_READ, ApiKeyScope.MARKETING_REPORTS_READ, ApiKeyScope.MARKETING_REPORTS_WRITE];
  const openScopeDocs = () => {
    renderTab();
    fireEvent.click(screen.getByText('API Documentation'));
    fireEvent.click(screen.getByText('Scopes'));
    // Anchors the negative case: the scope list itself rendered.
    expect(screen.getByText(ApiKeyScope.AI_CHAT)).toBeInTheDocument();
  };

  beforeEach(() => {
    h.keys = [activeKey];
    h.hasOverwatchAccess = false;
    h.createMutate.mockClear();
  });

  it('lists the notebook list under the notebook scope, not as open to every key', () => {
    openScopeDocs();
    expect(screen.queryByTestId('api-keys-scopes-open-endpoints')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId(`api-keys-scope-endpoints-${ApiKeyScope.READ_NOTEBOOKS}-toggle-btn`));
    const routes = within(screen.getByTestId(`api-keys-scope-endpoints-${ApiKeyScope.READ_NOTEBOOKS}-list`))
      .getAllByRole('listitem')
      .map(item => item.textContent);
    expect(routes).toContain('GET /api/sessions');
  });

  it('keeps the product scopes out of the New-Key modal and its Full access preset without Overwatch access', () => {
    renderTab();
    fireEvent.click(screen.getByText('Create API Key'));
    expect(screen.getByTestId(`api-key-scope-${ApiKeyScope.AI_CHAT}`)).toBeInTheDocument();
    for (const scope of PREMIUM) expect(screen.queryByTestId(`api-key-scope-${scope}`)).toBeNull();

    // Joy puts a clickable Chip's onClick on its inner action button.
    fireEvent.click(screen.getByTestId('api-key-preset-full').querySelector('button')!);
    fireEvent.change(screen.getByTestId('api-key-name-input').querySelector('input')!, {
      target: { value: 'Full key' },
    });
    fireEvent.click(screen.getByTestId('api-key-create-btn'));

    const { scopes } = h.createMutate.mock.calls[0][0] as { scopes: ApiKeyScope[] };
    expect(scopes).toContain(ApiKeyScope.AI_CHAT);
    for (const scope of PREMIUM) expect(scopes).not.toContain(scope);
  });

  it('re-seeds the Read-only default when Overwatch access resolves after mount', () => {
    const view = renderTab();
    h.hasOverwatchAccess = true;
    view.rerender(
      <CssVarsProvider theme={appTheme}>
        <UserApiKeysTab />
      </CssVarsProvider>
    );
    fireEvent.click(screen.getByText('Create API Key'));
    fireEvent.change(screen.getByTestId('api-key-name-input').querySelector('input')!, {
      target: { value: 'Read key' },
    });
    fireEvent.click(screen.getByTestId('api-key-create-btn'));

    const { scopes } = h.createMutate.mock.calls[0][0] as { scopes: ApiKeyScope[] };
    expect(scopes).toContain(ApiKeyScope.OVERWATCH_READ);
    expect(scopes).not.toContain(ApiKeyScope.MARKETING_REPORTS_WRITE);
  });

  const rerenderTab = (view: ReturnType<typeof renderTab>) =>
    view.rerender(
      <CssVarsProvider theme={appTheme}>
        <UserApiKeysTab />
      </CssVarsProvider>
    );

  const submitKey = (name: string) => {
    fireEvent.change(screen.getByTestId('api-key-name-input').querySelector('input')!, { target: { value: name } });
    fireEvent.click(screen.getByTestId('api-key-create-btn'));
    return (h.createMutate.mock.calls[0][0] as { scopes: ApiKeyScope[] }).scopes;
  };

  it('drops the product scopes from a Full access selection when Overwatch access is revoked', () => {
    h.hasOverwatchAccess = true;
    const view = renderTab();
    fireEvent.click(screen.getByText('Create API Key'));
    fireEvent.click(screen.getByTestId('api-key-preset-full').querySelector('button')!);
    h.hasOverwatchAccess = false;
    rerenderTab(view);

    const scopes = submitKey('Revoked key');
    expect(scopes).toContain(ApiKeyScope.AI_CHAT);
    for (const scope of PREMIUM) expect(scopes).not.toContain(scope);
  });

  it('drops the product scopes from a custom selection when Overwatch access is revoked', () => {
    h.hasOverwatchAccess = true;
    const view = renderTab();
    fireEvent.click(screen.getByText('Create API Key'));
    // Read-only plus one extra scope: a custom set that still holds overwatch:read.
    fireEvent.click(screen.getByTestId(`api-key-scope-${ApiKeyScope.AI_CHAT}`).querySelector('button')!);
    h.hasOverwatchAccess = false;
    rerenderTab(view);

    const scopes = submitKey('Revoked custom key');
    expect(scopes).toContain(ApiKeyScope.AI_CHAT);
    for (const scope of PREMIUM) expect(scopes).not.toContain(scope);
  });

  it('keeps a custom selection when Overwatch access resolves after the user picked scopes', () => {
    const view = renderTab();
    fireEvent.click(screen.getByText('Create API Key'));
    fireEvent.click(screen.getByTestId(`api-key-scope-${ApiKeyScope.AI_CHAT}`).querySelector('button')!);
    h.hasOverwatchAccess = true;
    rerenderTab(view);

    const scopes = submitKey('Custom key');
    expect(scopes).toContain(ApiKeyScope.AI_CHAT);
    for (const scope of PREMIUM) expect(scopes).not.toContain(scope);
  });

  it('leaves the product scopes out of the scope docs without Overwatch access', () => {
    openScopeDocs();
    for (const scope of PREMIUM) expect(screen.queryByText(scope)).toBeNull();
  });

  it('documents the product scopes with Overwatch access', () => {
    h.hasOverwatchAccess = true;
    openScopeDocs();
    for (const scope of PREMIUM) expect(screen.getByText(scope)).toBeInTheDocument();
  });
});

describe('UserApiKeysTab - Bob scopes', () => {
  beforeEach(() => {
    h.keys = [activeKey];
    h.hasOverwatchAccess = true;
    h.createMutate.mockClear();
  });

  // Opens the New-Key modal, picks a preset (none keeps the Read-only default), and returns what it mints.
  const mintScopes = (preset?: 'readwrite' | 'full') => {
    renderTab();
    fireEvent.click(screen.getByText('Create API Key'));
    // Joy puts a clickable Chip's onClick on its inner action button.
    if (preset) fireEvent.click(screen.getByTestId(`api-key-preset-${preset}`).querySelector('button')!);
    fireEvent.change(screen.getByTestId('api-key-name-input').querySelector('input')!, {
      target: { value: 'Bob key' },
    });
    fireEvent.click(screen.getByTestId('api-key-create-btn'));
    return (h.createMutate.mock.calls[0][0] as { scopes: ApiKeyScope[] }).scopes;
  };

  it('puts bob:read, and not bob:run, in the default Read-only selection', () => {
    const scopes = mintScopes();
    expect(scopes).toContain(ApiKeyScope.BOB_READ);
    expect(scopes).not.toContain(ApiKeyScope.BOB_RUN);
    expect(scopes).not.toContain(ApiKeyScope.WRITE_NOTEBOOKS);
  });

  it('keeps bob:run out of Read & write, which still carries bob:read', () => {
    const scopes = mintScopes('readwrite');
    // A write scope proves the preset click took effect: without it this case reads like Read-only.
    expect(scopes).toContain(ApiKeyScope.WRITE_NOTEBOOKS);
    expect(scopes).toContain(ApiKeyScope.BOB_READ);
    expect(scopes).not.toContain(ApiKeyScope.BOB_RUN);
  });

  it('adds bob:run only with Full access', () => {
    const scopes = mintScopes('full');
    expect(scopes).toContain(ApiKeyScope.BOB_READ);
    expect(scopes).toContain(ApiKeyScope.BOB_RUN);
  });
});

describe('UserApiKeysTab - skills:write', () => {
  beforeEach(() => {
    h.keys = [activeKey];
    h.hasOverwatchAccess = true;
    h.createMutate.mockClear();
  });

  const mintScopes = (preset?: 'readwrite' | 'full') => {
    renderTab();
    fireEvent.click(screen.getByText('Create API Key'));
    if (preset) fireEvent.click(screen.getByTestId(`api-key-preset-${preset}`).querySelector('button')!);
    fireEvent.change(screen.getByTestId('api-key-name-input').querySelector('input')!, {
      target: { value: 'Skills key' },
    });
    fireEvent.click(screen.getByTestId('api-key-create-btn'));
    return (h.createMutate.mock.calls[0][0] as { scopes: ApiKeyScope[] }).scopes;
  };

  it('keeps skills:write out of the default Read-only selection', () => {
    expect(mintScopes()).not.toContain(ApiKeyScope.SKILLS_WRITE);
  });

  it('keeps skills:write out of Read & write, despite its suffix', () => {
    const readwrite = mintScopes('readwrite');
    // A write scope proves the preset click took effect.
    expect(readwrite).toContain(ApiKeyScope.WRITE_NOTEBOOKS);
    expect(readwrite).not.toContain(ApiKeyScope.SKILLS_WRITE);
  });

  it('offers skills:write with Full access', () => {
    expect(mintScopes('full')).toContain(ApiKeyScope.SKILLS_WRITE);
  });

  it('keeps skills:review out of the default Read-only selection', () => {
    expect(mintScopes()).not.toContain(ApiKeyScope.SKILLS_REVIEW);
  });

  it('keeps skills:review out of Read & write', () => {
    const readwrite = mintScopes('readwrite');
    expect(readwrite).toContain(ApiKeyScope.WRITE_NOTEBOOKS);
    expect(readwrite).not.toContain(ApiKeyScope.SKILLS_REVIEW);
  });
});

describe('UserApiKeysTab - artifacts:publish', () => {
  beforeEach(() => {
    h.keys = [activeKey];
    h.hasOverwatchAccess = true;
    h.createMutate.mockClear();
  });

  const mintScopes = (preset?: 'readwrite' | 'full') => {
    renderTab();
    fireEvent.click(screen.getByText('Create API Key'));
    if (preset) fireEvent.click(screen.getByTestId(`api-key-preset-${preset}`).querySelector('button')!);
    fireEvent.change(screen.getByTestId('api-key-name-input').querySelector('input')!, {
      target: { value: 'Publish key' },
    });
    fireEvent.click(screen.getByTestId('api-key-create-btn'));
    return (h.createMutate.mock.calls[0][0] as { scopes: ApiKeyScope[] }).scopes;
  };

  it('keeps artifacts:publish out of the default Read-only selection', () => {
    expect(mintScopes()).not.toContain(ApiKeyScope.ARTIFACTS_PUBLISH);
  });

  it('keeps artifacts:publish out of Read & write', () => {
    const readwrite = mintScopes('readwrite');
    // A write scope proves the preset click took effect.
    expect(readwrite).toContain(ApiKeyScope.WRITE_NOTEBOOKS);
    expect(readwrite).not.toContain(ApiKeyScope.ARTIFACTS_PUBLISH);
  });

  it('offers artifacts:publish with Full access', () => {
    expect(mintScopes('full')).toContain(ApiKeyScope.ARTIFACTS_PUBLISH);
  });
});

describe('UserApiKeysTab - MCP access level', () => {
  beforeEach(() => {
    h.keys = [activeKey];
    h.billingOrgs = [];
    h.functionsEnabled = false;
    h.createMutate.mockClear();
  });

  const openModal = () => {
    renderTab();
    fireEvent.click(screen.getByText('Create API Key'));
  };
  const mcpChip = () => screen.getByTestId('api-key-preset-mcp').querySelector('button')!;
  const submit = () => {
    fireEvent.change(screen.getByTestId('api-key-name-input').querySelector('input')!, {
      target: { value: 'MCP key' },
    });
    fireEvent.click(screen.getByTestId('api-key-create-btn'));
    return h.createMutate.mock.calls[0][0] as {
      scopes: ApiKeyScope[];
      explicitScopeOnly?: boolean;
      exposureCeiling?: string;
      expiresAt?: Date;
      rateLimit?: { requestsPerMinute: number; requestsPerDay: number };
    };
  };

  afterEach(() => {
    h.billingOrgs = [];
  });

  it('switches an organization-billed form to personal billing before minting an MCP key', async () => {
    h.billingOrgs = [{ id: 'org-1', name: 'Billing organization' }];
    openModal();
    const billing = () => within(screen.getByTestId('api-key-billing-select')).getByRole('combobox');
    fireEvent.click(billing());
    fireEvent.click(screen.getByRole('option', { name: 'Billing organization (organization credits)' }));
    await waitFor(() =>
      expect(
        screen.getByText("This key's AI usage will debit the organization's shared credit pool.")
      ).toBeInTheDocument()
    );
    fireEvent.click(mcpChip());
    expect(billing()).toBeDisabled();
    await waitFor(() => expect(screen.getByText('This key bills your personal credit balance.')).toBeInTheDocument());
    const sent = submit();
    expect(sent.explicitScopeOnly).toBe(true);
    expect(sent).toHaveProperty('organizationId', undefined);
    expect(h.createMutate).toHaveBeenCalledTimes(1);
  });

  it('allows organization billing again after leaving the personal MCP preset', () => {
    h.billingOrgs = [{ id: 'org-1', name: 'Billing organization' }];
    openModal();
    const billing = () => within(screen.getByTestId('api-key-billing-select')).getByRole('combobox');
    fireEvent.click(mcpChip());
    expect(billing()).toBeDisabled();
    fireEvent.click(screen.getByTestId('api-key-preset-read').querySelector('button')!);
    expect(billing()).toBeEnabled();
    fireEvent.click(billing());
    fireEvent.click(screen.getByRole('option', { name: 'Billing organization (organization credits)' }));
    const sent = submit();
    expect(sent).not.toHaveProperty('explicitScopeOnly');
    expect(sent).not.toHaveProperty('exposureCeiling');
    expect(h.createMutate).toHaveBeenCalledWith(expect.objectContaining({ organizationId: 'org-1' }));
  });

  it('mints the MCP scopes with the flag, a private ceiling and a 180-day expiry', () => {
    openModal();
    fireEvent.click(mcpChip());
    expect(mcpChip()).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('api-key-exposure-ceiling-select')).toBeTruthy();
    const sent = submit();
    expect(sent.explicitScopeOnly).toBe(true);
    expect(sent.exposureCeiling).toBe('private');
    expect(sent.rateLimit).toEqual({ requestsPerMinute: 240, requestsPerDay: 5000 });
    expect(sent.scopes).toEqual(expect.arrayContaining([ApiKeyScope.ME_READ, ApiKeyScope.READ_NOTEBOOKS]));
    expect(sent.scopes).not.toContain(ApiKeyScope.FUNCTIONS_INVOKE);
    expect(sent.scopes).not.toContain(ApiKeyScope.AI_CHAT);
    expect(sent.scopes).not.toContain(ApiKeyScope.AI_GENERATE);
    expect(sent.scopes).not.toContain(ApiKeyScope.SKILLS_WRITE);
    const days = ((sent.expiresAt as Date).getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(179);
    expect(days).toBeLessThan(181);
  });

  it('sends neither MCP field once another access level is chosen', () => {
    openModal();
    fireEvent.click(mcpChip());
    fireEvent.click(screen.getByTestId('api-key-preset-read').querySelector('button')!);
    expect(mcpChip()).toHaveAttribute('aria-pressed', 'false');
    const sent = submit();
    expect(sent).not.toHaveProperty('explicitScopeOnly');
    expect(sent).not.toHaveProperty('exposureCeiling');
    expect(sent.rateLimit).toEqual({ requestsPerMinute: 60, requestsPerDay: 1000 });
  });

  it.each([
    ['ordinary', 'minute', 60],
    ['ordinary', 'day', 1000],
    ['mcp', 'minute', 240],
    ['mcp', 'day', 5000],
  ] as const)('preserves an explicitly restored %s default for %s when changing key kind', (kind, field, expected) => {
    openModal();
    if (kind === 'mcp') fireEvent.click(mcpChip());
    const input = screen.getByTestId(`api-key-rate-per-${field}-input`).querySelector('input')!;
    fireEvent.change(input, { target: { value: '30' } });
    fireEvent.change(input, { target: { value: String(expected) } });
    fireEvent.click(kind === 'mcp' ? screen.getByTestId('api-key-preset-read').querySelector('button')! : mcpChip());
    const rate = submit().rateLimit!;
    expect(field === 'minute' ? rate.requestsPerMinute : rate.requestsPerDay).toBe(expected);
  });

  it('uses kind defaults again for a new key after a custom key was created', () => {
    openModal();
    const input = screen.getByTestId('api-key-rate-per-minute-input').querySelector('input')!;
    fireEvent.change(input, { target: { value: '30' } });
    fireEvent.click(mcpChip());
    expect(submit().rateLimit?.requestsPerMinute).toBe(30);
    fireEvent.click(screen.getByTestId('api-key-created-continue-btn'));
    h.createMutate.mockClear();
    fireEvent.click(screen.getByTestId('api-keys-create-btn'));
    fireEvent.click(mcpChip());
    expect(submit().rateLimit).toEqual({ requestsPerMinute: 240, requestsPerDay: 5000 });
  });

  it('keeps rate limits the user typed when the key kind is switched either way', () => {
    const setRate = (which: 'minute' | 'day', value: string) =>
      fireEvent.change(screen.getByTestId(`api-key-rate-per-${which}-input`).querySelector('input')!, {
        target: { value },
      });
    openModal();
    setRate('minute', '30');
    fireEvent.click(mcpChip());
    setRate('day', '7000');
    fireEvent.click(screen.getByTestId('api-key-preset-read').querySelector('button')!);
    fireEvent.click(mcpChip());
    expect(submit().rateLimit).toEqual({ requestsPerMinute: 30, requestsPerDay: 7000 });
  });

  it('keeps the ticked functions scope, the ceiling and the expiry when the active MCP chip is clicked again', () => {
    h.functionsEnabled = true;
    try {
      openModal();
      fireEvent.click(mcpChip());
      fireEvent.click(screen.getByTestId('api-key-mcp-functions-invoke-checkbox').querySelector('input')!);
      fireEvent.click(within(screen.getByTestId('api-key-exposure-ceiling-select')).getByRole('combobox'));
      fireEvent.click(screen.getByRole('option', { name: /organization/i }));
      fireEvent.click(screen.getByText('Advanced settings'));
      fireEvent.click(within(screen.getByTestId('api-key-expiration-select')).getByRole('combobox'));
      fireEvent.click(screen.getByRole('option', { name: '30 days' }));
      fireEvent.click(mcpChip());
      const sent = submit();
      expect(sent.exposureCeiling).toBe('organization');
      const days = ((sent.expiresAt as Date).getTime() - Date.now()) / 86_400_000;
      expect(days).toBeGreaterThan(29);
      expect(days).toBeLessThan(31);
      expect(sent.scopes).toContain(ApiKeyScope.FUNCTIONS_INVOKE);
    } finally {
      h.functionsEnabled = false;
    }
  });

  it('posts both functions scopes once their opt-in checkboxes are ticked', () => {
    h.functionsEnabled = true;
    try {
      openModal();
      fireEvent.click(mcpChip());
      fireEvent.click(screen.getByTestId('api-key-mcp-functions-invoke-checkbox').querySelector('input')!);
      fireEvent.click(screen.getByTestId('api-key-mcp-functions-author-checkbox').querySelector('input')!);
      const sent = submit();
      expect(sent.scopes).toEqual(expect.arrayContaining([ApiKeyScope.FUNCTIONS_INVOKE, ApiKeyScope.FUNCTIONS_AUTHOR]));
      expect(sent.explicitScopeOnly).toBe(true);
    } finally {
      h.functionsEnabled = false;
    }
  });

  it('leaves the credit-spending datalake:query off an MCP key until it is ticked', () => {
    openModal();
    fireEvent.click(mcpChip());
    expect(screen.getByTestId('api-key-mcp-summary').textContent).toContain(
      'Searching notebooks with a query spends credits.'
    );
    expect(submit().scopes).not.toContain(ApiKeyScope.DATALAKE_QUERY);
    fireEvent.click(screen.getByTestId('api-key-created-continue-btn'));
    h.createMutate.mockClear();
    fireEvent.click(screen.getByTestId('api-keys-create-btn'));
    fireEvent.click(mcpChip());
    fireEvent.click(screen.getByTestId('api-key-mcp-datalake-query-checkbox').querySelector('input')!);
    const sent = submit();
    expect(sent.scopes).toEqual(expect.arrayContaining([ApiKeyScope.DATALAKE_QUERY, ApiKeyScope.DATALAKE_READ]));
  });

  it('posts the AI scopes once their opt-in checkboxes are ticked', () => {
    openModal();
    fireEvent.click(mcpChip());
    fireEvent.click(screen.getByTestId('api-key-mcp-ai-chat-checkbox').querySelector('input')!);
    fireEvent.click(screen.getByTestId('api-key-mcp-ai-generate-checkbox').querySelector('input')!);
    const summary = screen.getByTestId('api-key-mcp-summary');
    expect(summary.textContent).toContain('Also use AI generation (images, video, music and audio; uses credits)');
    const sent = submit();
    expect(sent.scopes).toEqual(expect.arrayContaining([ApiKeyScope.AI_CHAT, ApiKeyScope.AI_GENERATE]));
    expect(sent.explicitScopeOnly).toBe(true);
  });

  it('posts skills:write once its opt-in checkbox is ticked', () => {
    openModal();
    fireEvent.click(mcpChip());
    const checkbox = screen.getByTestId('api-key-mcp-skills-write-checkbox');
    expect(checkbox.textContent).toContain('submit new Skill Market versions');
    fireEvent.click(checkbox.querySelector('input')!);
    const sent = submit();
    expect(sent.scopes).toContain(ApiKeyScope.SKILLS_WRITE);
    expect(sent.explicitScopeOnly).toBe(true);
  });

  it('describes the full reach of each opt-in write scope and keeps ticked ones out of the Holds line', () => {
    openModal();
    fireEvent.click(mcpChip());
    const label = (scope: string) =>
      screen.getByTestId(`api-key-mcp-${scope.replace(':', '-')}-checkbox`).textContent ?? '';
    expect(label(ApiKeyScope.WRITE_PROJECTS)).toContain('create, change, share and delete your projects');
    expect(label(ApiKeyScope.WRITE_NOTEBOOKS)).toContain('share and delete your notebooks');
    expect(label(ApiKeyScope.WRITE_FILES)).toContain('upload, change and delete files');
    expect(label(ApiKeyScope.READ_PROJECTS)).toContain('with their members and invites');
    expect(label(ApiKeyScope.DATALAKE_WRITE)).toContain('create, change and delete data lakes');
    expect(label(ApiKeyScope.DATALAKE_WRITE)).toContain('connect and sync GitHub repos and Google Drive folders');
    expect(label(ApiKeyScope.READ_AGENTS)).toContain('waits for your approval');
    expect(label(ApiKeyScope.BOB_READ)).toContain('Bob reports');
    expect(label(ApiKeyScope.BOB_RUN)).toContain('publishes its report as you');
    for (const scope of [ApiKeyScope.WRITE_PROJECTS, ApiKeyScope.WRITE_FILES, ApiKeyScope.AI_CHAT]) {
      fireEvent.click(screen.getByTestId(`api-key-mcp-${scope.replace(':', '-')}-checkbox`).querySelector('input')!);
    }
    const holds =
      Array.from(screen.getByTestId('api-key-mcp-summary').querySelectorAll('p'))
        .map(p => p.textContent ?? '')
        .find(text => text.startsWith('Holds ')) ?? '';
    expect(holds).toContain(ApiKeyScope.READ_NOTEBOOKS);
    expect(holds).not.toContain(ApiKeyScope.WRITE_PROJECTS);
    expect(holds).not.toContain(ApiKeyScope.WRITE_FILES);
    expect(holds).not.toContain(ApiKeyScope.AI_CHAT);
    expect(submit().scopes).toEqual(
      expect.arrayContaining([ApiKeyScope.WRITE_PROJECTS, ApiKeyScope.WRITE_FILES, ApiKeyScope.AI_CHAT])
    );
  });

  it('posts a non-default exposure ceiling', () => {
    openModal();
    fireEvent.click(mcpChip());
    fireEvent.click(within(screen.getByTestId('api-key-exposure-ceiling-select')).getByRole('combobox'));
    fireEvent.click(screen.getByRole('option', { name: /organization/i }));
    expect(submit().exposureCeiling).toBe('organization');
  });

  it('keeps the MCP selection and its functions scope when the offered scopes change', () => {
    h.hasOverwatchAccess = true;
    h.functionsEnabled = true;
    try {
      const view = renderTab();
      fireEvent.click(screen.getByText('Create API Key'));
      fireEvent.click(mcpChip());
      fireEvent.click(screen.getByTestId('api-key-mcp-functions-invoke-checkbox').querySelector('input')!);
      h.hasOverwatchAccess = false;
      view.rerender(
        <CssVarsProvider theme={appTheme}>
          <UserApiKeysTab />
        </CssVarsProvider>
      );
      expect(mcpChip()).toHaveAttribute('aria-pressed', 'true');
      const sent = submit();
      expect(sent.explicitScopeOnly).toBe(true);
      expect(sent.scopes).toContain(ApiKeyScope.FUNCTIONS_INVOKE);
    } finally {
      h.hasOverwatchAccess = true;
      h.functionsEnabled = false;
    }
  });

  it('badges an MCP key in the list with its ceiling', () => {
    h.keys = [{ ...activeKey, explicitScopeOnly: true, exposureCeiling: 'organization' }];
    renderTab();
    expect(screen.getByTestId('api-key-mcp-badge-key-1').textContent).toContain('organization');
  });

  describe('Claude Code connect snippet', () => {
    const snippet = () => screen.queryByTestId('api-key-created-mcp-snippet');

    afterEach(() => {
      h.createResult = { key: 'b4m_live_newkey123' };
    });

    it('shows the hosted /mcp command for a new MCP key, at this origin, without repeating the key', () => {
      h.createResult = { key: 'b4m_live_newkey123', scopes: [ApiKeyScope.ME_READ], explicitScopeOnly: true };
      openModal();
      submit();

      const code = snippet()!.textContent!;
      expect(code).toContain(`claude mcp add --transport http bike4mind ${window.location.origin}/mcp`);
      expect(code).toContain("--header 'Authorization: Bearer ${B4M_API_KEY}'");
      expect(code).not.toContain('b4m_live_newkey123');
      expect(screen.getByTestId('api-key-created-snippet')).toBeInTheDocument();
    });

    it('tells a user who already added bike4mind what to do instead of re-adding', () => {
      h.createResult = { key: 'b4m_live_newkey123', scopes: [ApiKeyScope.ME_READ], explicitScopeOnly: true };
      openModal();
      submit();

      const hint = screen.getByTestId('api-key-created-mcp-snippet-hint').textContent!;
      expect(hint).toContain('Already added bike4mind?');
      expect(hint).toContain('claude mcp remove bike4mind --scope user');
    });

    it('does not carry the MCP flag from a created key into a later ordinary rotation', () => {
      h.createResult = { key: 'b4m_live_newkey123', scopes: [ApiKeyScope.ME_READ], explicitScopeOnly: true };
      openModal();
      submit();
      expect(snippet()).not.toBeNull();

      fireEvent.click(screen.getByRole('button', { name: /Copied My Key/ }));
      fireEvent.click(screen.getByRole('button', { name: 'Rotate key' }));

      expect(screen.getByTestId('api-key-created-dialog')).toBeInTheDocument();
      expect(snippet()).toBeNull();
    });

    it('omits it for a key that is not an MCP key', () => {
      h.createResult = { key: 'b4m_live_newkey123', scopes: [ApiKeyScope.ME_READ] };
      openModal();
      submit();

      expect(screen.getByTestId('api-key-created-dialog')).toBeInTheDocument();
      expect(snippet()).toBeNull();
    });

    it('shows it after rotating an MCP key, reading the flag off the list', () => {
      h.keys = [{ ...activeKey, explicitScopeOnly: true }];
      renderTab();
      fireEvent.click(screen.getByRole('button', { name: 'Rotate key' }));

      expect(snippet()!.textContent).toContain(`${window.location.origin}/mcp`);
    });

    it('omits it after rotating an ordinary key', () => {
      renderTab();
      fireEvent.click(screen.getByRole('button', { name: 'Rotate key' }));

      expect(screen.getByTestId('api-key-created-dialog')).toBeInTheDocument();
      expect(snippet()).toBeNull();
    });
  });
});

describe('UserApiKeysTab - API key trust gate', () => {
  const blocked = {
    canCreate: false,
    message: 'Verify your account to create API keys.',
    refusedOrgIds: [] as string[],
  };
  const accessDenied = {
    canCreate: false,
    message: 'API keys require an active paid subscription',
    refusedOrgIds: ['org-1'],
  };

  beforeEach(() => {
    h.keys = [activeKey];
    h.eligibility = { canCreate: true, message: null, refusedOrgIds: [] };
    h.billingOrgs = [];
    h.createMutate.mockClear();
  });

  const openModalAndName = () => {
    renderTab();
    fireEvent.click(screen.getByTestId('api-keys-create-btn'));
    fireEvent.change(screen.getByTestId('api-key-name-input').querySelector('input')!, {
      target: { value: 'Gated key' },
    });
  };

  it('shows no alert and enables submit when the user can create keys', () => {
    openModalAndName();

    expect(screen.queryByTestId('api-key-gate-alert')).not.toBeInTheDocument();
    expect(screen.getByTestId('api-key-create-btn')).toBeEnabled();
  });

  it('explains the block on the tab and disables create when blocked and no organization can be billed', () => {
    h.eligibility = blocked;
    renderTab();

    expect(screen.getByTestId('api-keys-create-btn')).toBeDisabled();
    expect(screen.getByTestId('api-keys-gate-notice')).toHaveTextContent(blocked.message);
  });

  it('shows no tab notice when the user can create keys', () => {
    renderTab();

    expect(screen.queryByTestId('api-keys-gate-notice')).not.toBeInTheDocument();
    expect(screen.getByTestId('api-keys-create-btn')).toBeEnabled();
  });

  it('keeps the main create button enabled and the notice hidden when blocked but an organization can be billed', () => {
    h.eligibility = blocked;
    h.billingOrgs = [{ id: 'org-1', name: 'Acme' }];
    renderTab();

    expect(screen.getByTestId('api-keys-create-btn')).toBeEnabled();
    expect(screen.queryByTestId('api-keys-gate-notice')).not.toBeInTheDocument();
  });

  it('disables create on the tab when the access switch refuses org billing too, even with an organization', () => {
    h.eligibility = accessDenied;
    h.billingOrgs = [{ id: 'org-1', name: 'Acme' }];
    renderTab();

    expect(screen.getByTestId('api-keys-create-btn')).toBeDisabled();
    expect(screen.getByTestId('api-keys-gate-notice')).toHaveTextContent(accessDenied.message);
  });

  it('shows the alert with the org hint and disables submit while billing a personal account, then clears both on picking an org', async () => {
    h.eligibility = blocked;
    h.billingOrgs = [{ id: 'org-1', name: 'Acme' }];
    openModalAndName();

    const alert = screen.getByTestId('api-key-gate-alert');
    expect(alert).toHaveTextContent(blocked.message);
    expect(alert).toHaveTextContent('You can still create a key billed to an organization you manage.');
    expect(screen.getByTestId('api-key-create-btn')).toBeDisabled();

    fireEvent.click(within(screen.getByTestId('api-key-billing-select')).getByRole('combobox'));
    fireEvent.click(await screen.findByRole('option', { name: /Acme/ }));

    expect(screen.queryByTestId('api-key-gate-alert')).not.toBeInTheDocument();
    expect(screen.getByTestId('api-key-create-btn')).toBeEnabled();
  });

  describe('access switch refusing some organizations', () => {
    const switchRefusal = {
      canCreate: false,
      message: 'API keys require an active paid subscription',
      refusedOrgIds: ['org-free'],
    };

    const pickOrg = async (name: RegExp) => {
      fireEvent.click(within(screen.getByTestId('api-key-billing-select')).getByRole('combobox'));
      fireEvent.click(await screen.findByRole('option', { name }));
    };

    it('disables a refused organization option so billing stays personal', async () => {
      h.eligibility = switchRefusal;
      h.billingOrgs = [
        { id: 'org-free', name: 'FreeCo' },
        { id: 'org-paid', name: 'PaidCo' },
      ];
      openModalAndName();
      fireEvent.click(within(screen.getByTestId('api-key-billing-select')).getByRole('combobox'));
      const freeCo = await screen.findByRole('option', { name: /FreeCo/ });
      expect(freeCo).toHaveAttribute('aria-disabled', 'true');
      fireEvent.click(freeCo);

      expect(screen.getByText('This key bills your personal credit balance.')).toBeInTheDocument();
      expect(screen.getByTestId('api-key-create-btn')).toBeDisabled();
    });

    it('enables submit when the selected organization is admitted', async () => {
      h.eligibility = switchRefusal;
      h.billingOrgs = [
        { id: 'org-free', name: 'FreeCo' },
        { id: 'org-paid', name: 'PaidCo' },
      ];
      openModalAndName();
      await pickOrg(/PaidCo/);

      expect(screen.queryByTestId('api-key-gate-alert')).not.toBeInTheDocument();
      expect(screen.getByTestId('api-key-create-btn')).toBeEnabled();
    });

    it('offers the organization hint while billing personal when some organization is admitted', () => {
      h.eligibility = switchRefusal;
      h.billingOrgs = [
        { id: 'org-free', name: 'FreeCo' },
        { id: 'org-paid', name: 'PaidCo' },
      ];
      openModalAndName();

      expect(screen.getByTestId('api-key-gate-alert')).toHaveTextContent('organization you manage');
    });

    it('disables create on the tab with no organization hint when every organization is refused', () => {
      h.eligibility = { ...switchRefusal, refusedOrgIds: ['org-free', 'org-other'] };
      h.billingOrgs = [
        { id: 'org-free', name: 'FreeCo' },
        { id: 'org-other', name: 'OtherCo' },
      ];
      renderTab();

      expect(screen.getByTestId('api-keys-create-btn')).toBeDisabled();
      expect(screen.getByTestId('api-keys-gate-notice')).toHaveTextContent(switchRefusal.message);
    });
  });
});

describe('UserApiKeysTab - personas:mint', () => {
  beforeEach(() => {
    h.keys = [activeKey];
    h.hasOverwatchAccess = true;
    h.scopeBypass = true;
    h.eligibility = { canCreate: true, message: null, refusedOrgIds: [] };
    h.createMutate.mockClear();
  });
  afterEach(() => {
    h.scopeBypass = false;
  });

  const openModal = (preset?: 'full') => {
    renderTab();
    fireEvent.click(screen.getByText('Create API Key'));
    if (preset) fireEvent.click(screen.getByTestId(`api-key-preset-${preset}`).querySelector('button')!);
    fireEvent.change(screen.getByTestId('api-key-name-input').querySelector('input')!, {
      target: { value: 'Persona bot' },
    });
  };
  const minted = () => (h.createMutate.mock.calls[0][0] as { scopes: ApiKeyScope[] }).scopes;

  it('leaves personas:mint out of Full access for a user who may hold it', () => {
    openModal('full');
    expect(screen.getByTestId('api-key-scope-personas:mint')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('api-key-create-btn'));
    expect(minted()).toContain(ApiKeyScope.BOB_RUN);
    expect(minted()).not.toContain(ApiKeyScope.PERSONAS_MINT);
  });

  it('grants personas:mint when it is ticked explicitly', () => {
    openModal();
    const chip = screen.getByTestId('api-key-scope-personas:mint');
    fireEvent.click(chip.querySelector('button') ?? chip);
    fireEvent.click(screen.getByTestId('api-key-create-btn'));
    expect(minted()).toContain(ApiKeyScope.PERSONAS_MINT);
  });
});

describe('UserApiKeysTab - api-keys:manage', () => {
  beforeEach(() => {
    h.keys = [activeKey];
    h.hasOverwatchAccess = true;
    h.eligibility = { canCreate: true, message: null, refusedOrgIds: [] };
    h.createMutate.mockClear();
  });

  const openModal = (preset?: 'readwrite' | 'full') => {
    renderTab();
    fireEvent.click(screen.getByText('Create API Key'));
    if (preset) fireEvent.click(screen.getByTestId(`api-key-preset-${preset}`).querySelector('button')!);
    fireEvent.change(screen.getByTestId('api-key-name-input').querySelector('input')!, {
      target: { value: 'Key manager' },
    });
  };
  const minted = () => (h.createMutate.mock.calls[0][0] as { scopes: ApiKeyScope[] }).scopes;

  it.each([
    ['Read-only (default)', undefined],
    ['Read & write', 'readwrite'],
  ] as const)('leaves api-keys:manage out of %s', (_label, preset) => {
    openModal(preset);
    fireEvent.click(screen.getByTestId('api-key-create-btn'));
    expect(minted()).not.toContain(ApiKeyScope.API_KEYS_MANAGE);
  });

  it('leaves api-keys:manage out of Full access', () => {
    openModal('full');
    expect(screen.getByTestId('api-key-scope-api-keys:manage')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('api-key-create-btn'));
    // A spend scope proves the Full access click took effect.
    expect(minted()).toContain(ApiKeyScope.AI_GENERATE);
    expect(minted()).not.toContain(ApiKeyScope.API_KEYS_MANAGE);
  });

  it('grants api-keys:manage when it is ticked explicitly', () => {
    openModal();
    const chip = screen.getByTestId('api-key-scope-api-keys:manage');
    fireEvent.click(chip.querySelector('button') ?? chip);
    fireEvent.click(screen.getByTestId('api-key-create-btn'));
    expect(minted()).toContain(ApiKeyScope.API_KEYS_MANAGE);
  });
});
