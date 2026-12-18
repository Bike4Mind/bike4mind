import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { getThemeConfig } from '@client/app/utils/themes';

type Mapping = {
  id: string;
  mainModelId: string;
  rapidModelId: string;
  enabled: boolean;
  priority: number;
  maxTokens: number;
  responseStyle: string;
  maxLatency: number;
  systemPrompt: string;
};

const mocks = vi.hoisted(() => ({
  apiGet: vi.fn(),
  updateSettings: vi.fn(),
  deleteMapping: vi.fn(),
  useBlocker: vi.fn(() => ({ status: 'idle' })),
  pageSettings: {} as Record<string, unknown>,
}));

const defaultPageSettings = {
  transitionMode: 'replace',
  fallbackBehavior: 'continue',
  maxAcceptableLatency: 2000,
  minSuccessRate: 90,
};

vi.mock('@client/app/contexts/ApiContext', () => ({ api: { get: mocks.apiGet } }));
vi.mock('@client/app/hooks/useAdminSettingsCache', () => ({
  useAdminSettingsCache: () => ({
    isLoading: false,
    settings: {
      RapidReplySettings: mocks.pageSettings,
    },
  }),
}));
vi.mock('@client/app/hooks/data/settings', () => ({
  useExperimentalFeatureSettings: () => ({
    isLoading: false,
    data: [{ settingName: 'EnableRapidReply', settingValue: 'false' }],
  }),
  useUpdateSettings: () => ({ mutateAsync: mocks.updateSettings, isPending: false }),
}));
vi.mock('@client/app/hooks/data/useModelInfo', () => ({
  useModelInfo: () => ({ data: [{ id: 'main-model', name: 'Main model' }] }),
}));
vi.mock('@client/app/hooks/data/rapidReplyMutations', () => ({
  useSaveMapping: () => ({ mutateAsync: vi.fn(), isPending: false, error: null }),
  useDeleteMapping: () => ({ mutate: mocks.deleteMapping, isPending: false, error: null }),
  useTestConfiguration: () => ({ mutateAsync: vi.fn(), isPending: false, error: null, data: undefined }),
}));
vi.mock('@client/app/components/help/ContextHelpButton', () => ({ default: () => null }));
vi.mock('@tanstack/react-router', async () => ({
  ...(await import('./__tests__/fakeAdminRouter')).fakeRouterModule,
  useBlocker: mocks.useBlocker,
}));

import { useUser } from '@client/app/contexts/UserContext';
import { fakeAdminRouter } from './__tests__/fakeAdminRouter';
import RapidReplyTab from './RapidReplyTab';

type CurrentUser = ReturnType<typeof useUser.getState>['currentUser'];
const signIn = (user: { isAdmin: boolean; adminPermissions?: string[] }) =>
  useUser.setState({ currentUser: user as unknown as CurrentUser });

const appTheme = extendTheme({ ...getThemeConfig() });

const mapping = (overrides: Partial<Mapping> = {}): Mapping => ({
  id: 'mapping-1',
  mainModelId: 'main-model',
  rapidModelId: 'fast-model',
  enabled: true,
  priority: 1,
  maxTokens: 100,
  responseStyle: 'auto',
  maxLatency: 1500,
  systemPrompt: 'Acknowledge briefly.',
  ...overrides,
});

let mappingsResponse: { mappings: Mapping[]; unavailableRapidModelIds?: string[] } | Error;

const renderTab = () =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <CssVarsProvider theme={appTheme}>
        <RapidReplyTab />
      </CssVarsProvider>
    </QueryClientProvider>
  );

beforeEach(() => {
  mappingsResponse = { mappings: [mapping()] };
  mocks.apiGet.mockReset().mockImplementation(async (url: string) => {
    if (url.endsWith('/mappings')) {
      if (mappingsResponse instanceof Error) throw mappingsResponse;
      return { data: mappingsResponse };
    }
    return { data: null };
  });
  mocks.pageSettings = { ...defaultPageSettings };
  mocks.updateSettings.mockReset().mockResolvedValue({});
  mocks.deleteMapping.mockReset();
  fakeAdminRouter.reset({ tab: 'rapid-reply' });
  signIn({ isAdmin: true });
});

describe('RapidReplyTab', () => {
  it('opens with the page header and adds no padding of its own', () => {
    renderTab();

    const tab = screen.getByTestId('admin-rapid-reply-tab');
    const header = tab.firstElementChild as HTMLElement;
    expect(header).toHaveAttribute('data-testid', 'admin-page-header');
    expect(within(header).getByRole('heading', { level: 1 }).textContent).toBe('Rapid reply');
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    expect(tab).toHaveStyle({ maxWidth: '1280px' });
    expect(tab).not.toHaveStyle({ padding: '16px' });
    expect(tab.querySelector('.MuiCard-root')).toBeNull();
  });

  it('labels the views with plain text tabs', () => {
    renderTab();

    for (const name of ['Models', 'Metrics', 'Test']) {
      const tab = screen.getByRole('tab', { name });
      expect(tab.querySelector('svg')).toBeNull();
    }
  });

  it('lists mappings in a table and flags an unavailable rapid model', async () => {
    mappingsResponse = { mappings: [mapping()], unavailableRapidModelIds: ['fast-model'] };
    renderTab();

    const table = await screen.findByTestId('rapid-reply-mappings-table');
    expect(await within(table).findByText('main-model')).toBeTruthy();
    expect(screen.getByTestId('rapid-reply-mapping-unavailable-chip').textContent).toBe('Model unavailable');
    expect(screen.getByRole('heading', { level: 2, name: /Model mappings \(1\)/ })).toBeTruthy();
  });

  it('shows the empty state with the next step when there are no mappings', async () => {
    mappingsResponse = { mappings: [] };
    renderTab();

    const empty = await screen.findByTestId('admin-empty-state');
    expect(empty.textContent).toContain('No model mappings yet');
    expect(within(empty).getByTestId('rapid-reply-create-first-mapping-btn')).toBeTruthy();
    expect(screen.queryByTestId('rapid-reply-new-mapping-btn')).toBeNull();
  });

  it('shows an error with a retry when mappings fail to load', async () => {
    mappingsResponse = new Error('boom');
    renderTab();

    expect((await screen.findByTestId('admin-error-state')).textContent).toContain(
      'Model mappings could not be loaded.'
    );
    mappingsResponse = { mappings: [mapping()] };
    fireEvent.click(screen.getByTestId('admin-error-retry-btn'));
    expect(await screen.findByTestId('rapid-reply-mappings-table')).toBeTruthy();
  });

  it('stages every setting into one SaveBar and saves only what changed', async () => {
    renderTab();

    expect(screen.queryByTestId('admin-save-bar')).toBeNull();
    expect(screen.queryByRole('button', { name: /save settings|save thresholds/i })).toBeNull();

    fireEvent.click(within(screen.getByTestId('rapid-reply-enabled-switch')).getByRole('switch'));
    expect(screen.getByTestId('admin-save-bar').textContent).toContain('1 unsaved change');

    fireEvent.click(screen.getByRole('tab', { name: 'Metrics' }));
    fireEvent.change(screen.getByTestId('rapid-reply-max-latency-input').querySelector('input')!, {
      target: { value: '1500' },
    });
    expect(screen.getAllByTestId('admin-save-bar')).toHaveLength(1);
    expect(screen.getByTestId('admin-save-bar').textContent).toContain('2 unsaved changes');

    fireEvent.click(screen.getByTestId('admin-save-confirm-btn'));
    await waitFor(() => expect(screen.queryByTestId('admin-save-bar')).toBeNull());

    expect(mocks.updateSettings).toHaveBeenCalledWith({ key: 'EnableRapidReply', value: true });
    expect(mocks.updateSettings).toHaveBeenLastCalledWith({
      key: 'RapidReplySettings',
      value: {
        transitionMode: 'replace',
        fallbackBehavior: 'continue',
        maxAcceptableLatency: 1500,
        minSuccessRate: 90,
      },
    });
  });

  it('keeps every staged RapidReplySettings field when the SaveBar writes them one after another', async () => {
    renderTab();

    fireEvent.click(within(screen.getByTestId('rapid-reply-transition-mode-select')).getByRole('combobox'));
    fireEvent.click(screen.getByRole('option', { name: 'append' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Metrics' }));
    fireEvent.change(screen.getByTestId('rapid-reply-max-latency-input').querySelector('input')!, {
      target: { value: '1500' },
    });
    fireEvent.change(screen.getByTestId('rapid-reply-min-success-rate-input').querySelector('input')!, {
      target: { value: '80' },
    });
    expect(screen.getByTestId('admin-save-bar').textContent).toContain('3 unsaved changes');

    fireEvent.click(screen.getByTestId('admin-save-confirm-btn'));
    await waitFor(() => expect(screen.queryByTestId('admin-save-bar')).toBeNull());

    // Each field is its own draft and its own write; each write builds on the one before it, so the
    // last write carries all three edits rather than only its own field over the stale baseline.
    const writes = mocks.updateSettings.mock.calls.map(([call]) => call);
    expect(writes).toHaveLength(3);
    expect(writes.every(write => write.key === 'RapidReplySettings')).toBe(true);
    expect(writes.at(-1)).toEqual({
      key: 'RapidReplySettings',
      value: {
        transitionMode: 'append',
        fallbackBehavior: 'continue',
        maxAcceptableLatency: 1500,
        minSuccessRate: 80,
      },
    });
  });

  it.each([
    [
      'latency 499',
      'rapid-reply-max-latency-input',
      '499',
      'Max acceptable latency: Enter a whole number from 500 to 5000 ms',
    ],
    [
      'latency 5001',
      'rapid-reply-max-latency-input',
      '5001',
      'Max acceptable latency: Enter a whole number from 500 to 5000 ms',
    ],
    [
      'latency empty',
      'rapid-reply-max-latency-input',
      '',
      'Max acceptable latency: Enter a whole number from 500 to 5000 ms',
    ],
    [
      'latency 1500.5',
      'rapid-reply-max-latency-input',
      '1500.5',
      'Max acceptable latency: Enter a whole number from 500 to 5000 ms',
    ],
    [
      'min success rate 150',
      'rapid-reply-min-success-rate-input',
      '150',
      'Min success rate: Enter a whole number from 0 to 100%',
    ],
  ])('blocks the save for %s', (_label, testId, value, reason) => {
    renderTab();

    fireEvent.click(screen.getByRole('tab', { name: 'Metrics' }));
    fireEvent.change(screen.getByTestId(testId).querySelector('input')!, { target: { value } });

    const bar = screen.getByTestId('admin-save-bar');
    expect(bar.textContent).toContain(reason);
    expect(within(bar).getByTestId('admin-save-confirm-btn')).toBeDisabled();
    fireEvent.keyDown(window, { key: 's', metaKey: true });
    expect(mocks.updateSettings).not.toHaveBeenCalled();
  });

  it('shows a stored min success rate of 0 instead of the default', () => {
    mocks.pageSettings = { ...defaultPageSettings, minSuccessRate: 0 };
    renderTab();

    fireEvent.click(screen.getByRole('tab', { name: 'Metrics' }));
    expect(
      (screen.getByTestId('rapid-reply-min-success-rate-input').querySelector('input') as HTMLInputElement).value
    ).toBe('0');
  });

  it('says the switch was saved when rewriting the settings fails', async () => {
    mocks.updateSettings.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('boom'));
    renderTab();

    fireEvent.click(within(screen.getByTestId('rapid-reply-enabled-switch')).getByRole('switch'));
    fireEvent.click(screen.getByTestId('admin-save-confirm-btn'));

    await waitFor(() => expect(screen.getByTestId('admin-save-bar').textContent).toContain('the switch was saved'));
    expect(screen.getByTestId('admin-save-bar').textContent).toContain('boom');
    expect(mocks.updateSettings).toHaveBeenCalledTimes(2);
  });

  it('confirms a delete in a dialog instead of the browser prompt', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm');
    renderTab();

    const row = await screen.findByTestId('admin-table-row-mapping-1');
    // One menu trigger per row, so the actions fit the table's actions column.
    expect(within(row).getAllByRole('button')).toHaveLength(1);
    fireEvent.click(within(row).getByTestId('rapid-reply-mapping-actions-mapping-1'));
    fireEvent.click(screen.getByTestId('rapid-reply-delete-mapping-mapping-1'));
    // Picking from the menu must not also activate the row, which opens the editor.
    expect(screen.queryByTestId('rapid-reply-mapping-dialog')).toBeNull();
    const dialog = screen.getByTestId('rapid-reply-delete-dialog');
    expect(dialog.textContent).toContain('This cannot be undone.');

    fireEvent.click(within(dialog).getByTestId('rapid-reply-delete-confirm-btn'));
    expect(mocks.deleteMapping).toHaveBeenCalledWith('mapping-1', expect.anything());
    expect(confirmSpy).not.toHaveBeenCalled();
  });

  it('shows the metrics empty state with a way back to the mappings', async () => {
    renderTab();

    fireEvent.click(screen.getByRole('tab', { name: 'Metrics' }));
    const empty = await screen.findByTestId('admin-empty-state');
    expect(empty.textContent).toContain('No rapid replies yet');

    fireEvent.click(within(empty).getByTestId('rapid-reply-metrics-open-models-btn'));
    expect(screen.getByRole('tab', { name: 'Models' })).toHaveAttribute('aria-selected', 'true');
  });
});

describe('RapidReplyTab write controls for a delegate', () => {
  // Joy puts the testid on a control's root and the disabled flag on its inner input or button.
  const isDisabled = (testId: string) => {
    const element = screen.getByTestId(testId);
    const inner = element.querySelector('input, button');
    return (
      element.matches(':disabled') ||
      element.getAttribute('aria-disabled') === 'true' ||
      (inner instanceof HTMLInputElement || inner instanceof HTMLButtonElement ? inner.disabled : false)
    );
  };

  const writeControlStates = async () => {
    renderTab();
    const row = await screen.findByTestId('admin-table-row-mapping-1');
    const states: Record<string, boolean> = {};
    for (const testId of [
      'rapid-reply-enabled-switch',
      'rapid-reply-transition-mode-select',
      'rapid-reply-new-mapping-btn',
    ]) {
      states[testId] = isDisabled(testId);
    }
    fireEvent.click(within(row).getByTestId('rapid-reply-mapping-actions-mapping-1'));
    for (const testId of ['rapid-reply-edit-mapping-mapping-1', 'rapid-reply-delete-mapping-mapping-1']) {
      states[testId] = isDisabled(testId);
    }
    fireEvent.click(screen.getByRole('tab', { name: 'Metrics' }));
    for (const testId of ['rapid-reply-max-latency-input', 'rapid-reply-min-success-rate-input']) {
      states[testId] = isDisabled(testId);
    }
    return states;
  };

  it('opens for a support reader with every write disabled and naming settings:manage', async () => {
    signIn({ isAdmin: false, adminPermissions: ['support:read'] });
    const states = await writeControlStates();
    expect(Object.values(states).every(Boolean)).toBe(true);
    expect(Object.keys(states)).toHaveLength(7);
    expect(screen.getAllByTestId('admin-missing-permission-action')[0]).toHaveAttribute(
      'aria-label',
      expect.stringContaining('settings:manage')
    );
  });

  it('disables Create mapping in the empty state for a support reader only', async () => {
    mappingsResponse = { mappings: [] };
    signIn({ isAdmin: false, adminPermissions: ['support:read'] });
    const { unmount } = renderTab();
    expect(await screen.findByTestId('rapid-reply-create-first-mapping-btn')).toBeDisabled();
    unmount();

    signIn({ isAdmin: false, adminPermissions: ['support:read', 'settings:manage'] });
    renderTab();
    expect(await screen.findByTestId('rapid-reply-create-first-mapping-btn')).not.toBeDisabled();
  });

  it('keeps the mapping editor from saving for a support reader', async () => {
    signIn({ isAdmin: false, adminPermissions: ['support:read'] });
    renderTab();
    fireEvent.click(await screen.findByTestId('admin-table-row-mapping-1'));
    expect(isDisabled('rapid-reply-mapping-save-btn')).toBe(true);
  });

  it('leaves every write enabled for a delegate who also holds settings:manage', async () => {
    signIn({ isAdmin: false, adminPermissions: ['support:read', 'settings:manage'] });
    const states = await writeControlStates();
    expect(states).toEqual(Object.fromEntries(Object.keys(states).map(testId => [testId, false])));
    expect(screen.queryByTestId('admin-missing-permission-action')).toBeNull();
  });
});
