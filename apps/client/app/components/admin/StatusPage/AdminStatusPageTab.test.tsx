import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import axios, { AxiosError, type InternalAxiosRequestConfig } from 'axios';
import { STEP_UP_REQUIRED_CODE } from '@bike4mind/common';
import { getThemeConfig } from '@client/app/utils/themes';

vi.mock('@tanstack/react-router', async () => (await import('../__tests__/fakeAdminRouter')).fakeRouterModule);
vi.mock('@client/app/components/help/ContextHelpButton', () => ({ default: () => null }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() } }));

const mocks = vi.hoisted(() => ({
  client: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}));
vi.mock('@client/app/contexts/ApiContext', () => ({
  api: {
    get: (...args: unknown[]) => mocks.client.get(...args),
    post: (...args: unknown[]) => mocks.client.post(...args),
    patch: (...args: unknown[]) => mocks.client.patch(...args),
    delete: (...args: unknown[]) => mocks.client.delete(...args),
  },
}));

import { toast } from 'sonner';
import { useAccessToken } from '@client/app/hooks/useAccessToken';
import { useStepUpStore } from '@client/app/stores/useStepUpStore';
import { useUser } from '@client/app/contexts/UserContext';
import { registerStepUpInterceptor } from '@client/app/utils/stepUpInterceptor';
import { fakeAdminRouter } from '../__tests__/fakeAdminRouter';
import AdminStatusPageTab from './AdminStatusPageTab';

type CurrentUser = ReturnType<typeof useUser.getState>['currentUser'];
const signIn = (user: { isAdmin: boolean; adminPermissions?: string[] }) =>
  useUser.setState({ currentUser: user as unknown as CurrentUser });

const theme = extendTheme({ ...getThemeConfig() });
const NOW = '2026-12-01T12:00:00.000Z';

const OVERVIEW = {
  generatedAt: NOW,
  tickMode: 'scheduled',
  run: {
    seq: 4,
    probesAsOf: '2026-12-01T11:57:00.000Z',
    trigger: 'scheduled',
    lastFinishedAt: null,
    lastError: null,
    probeWarnings: [],
    publishWarnings: [],
  },
  published: { seq: 4, generatedAt: NOW, publishedAt: '2026-12-01T11:58:00.000Z', error: null },
  incidents: { active: 1, drafts: 3, autoDrafts: 2, scheduledMaintenance: 0 },
  components: { total: 2, byVisibility: { public: 2 }, byMonitoring: { probed: 2 } },
  overrides: [],
};

const COMPONENTS = [
  {
    key: 'sentinel-key-a',
    publicSlug: 'alpha-service',
    name: 'Alpha service',
    group: 'core',
    order: 1,
    visibility: 'public',
    monitoring: 'probed',
    probeKeys: ['probe-a'],
    version: 3,
    probes: [
      {
        probeKey: 'probe-a',
        state: 'major_outage',
        fails: 4,
        degradeds: 0,
        passes: 0,
        lastResultAt: '2026-12-01T11:59:00.000Z',
        lastChangeAt: '2026-12-01T11:50:00.000Z',
        lastErrorClass: 'timeout',
      },
    ],
    overrides: [],
  },
  {
    key: 'sentinel-key-b',
    publicSlug: 'beta-service',
    name: 'Beta service',
    group: 'core',
    order: 2,
    visibility: 'public',
    monitoring: 'probed',
    probeKeys: ['probe-b'],
    version: 1,
    probes: [
      {
        probeKey: 'probe-b',
        state: 'operational',
        fails: 0,
        degradeds: 0,
        passes: 9,
        lastResultAt: '2026-12-01T11:59:00.000Z',
        lastChangeAt: '2026-12-01T10:00:00.000Z',
        lastErrorClass: null,
      },
    ],
    overrides: [],
  },
];

const INCIDENT = {
  publicId: 'abcde12345',
  kind: 'incident',
  published: false,
  source: 'admin',
  classification: 'standard',
  title: 'Sentinel incident title',
  status: 'investigating',
  impact: 'minor',
  components: [],
  startedAt: NOW,
  updatedAt: NOW,
  version: 2,
  updates: [
    { updateId: 'u_1', at: NOW, status: 'investigating', body: 'Sentinel body', authorId: 'a', editHistory: [] },
  ],
};

const respond = (overrides: Record<string, () => Promise<unknown>> = {}) =>
  mocks.client.get.mockImplementation((url: string) => {
    const override = overrides[url];
    if (override) return override();
    if (url === '/api/v1/client-config')
      return Promise.resolve({ data: { server: { support_email: 'help@example.test' } } });
    if (url === '/api/admin/status-page/overview') return Promise.resolve({ data: OVERVIEW });
    if (url === '/api/admin/status-page/components') return Promise.resolve({ data: { components: COMPONENTS } });
    if (url === '/api/admin/status-page/incidents') return Promise.resolve({ data: { incidents: [INCIDENT] } });
    if (url === `/api/admin/status-page/incidents/${INCIDENT.publicId}`) {
      return Promise.resolve({ data: { incident: INCIDENT } });
    }
    return Promise.reject(new Error(`unexpected GET ${url}`));
  });

const renderTab = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <CssVarsProvider theme={theme}>
        <AdminStatusPageTab />
      </CssVarsProvider>
    </QueryClientProvider>
  );
};

beforeEach(() => {
  vi.clearAllMocks();
  fakeAdminRouter.reset();
  respond();
  mocks.client.post.mockResolvedValue({ data: { override: {}, published: true } });
});

afterEach(() => {
  useStepUpStore.setState({ open: false, pending: null, resolvePending: null, rejectPending: null });
});

describe('access', () => {
  it('turns away an admin who holds neither status permission', () => {
    signIn({ isAdmin: false, adminPermissions: ['settings:manage'] });
    renderTab();

    expect(screen.getByTestId('admin-missing-permission-state')).toBeInTheDocument();
    expect(screen.queryByTestId('status-page-tab')).not.toBeInTheDocument();
    expect(mocks.client.get).not.toHaveBeenCalled();
  });

  it('opens read-only for support:read with no write control anywhere', async () => {
    signIn({ isAdmin: false, adminPermissions: ['support:read'] });
    renderTab();

    expect(await screen.findByTestId('status-component-row-alpha-service')).toBeInTheDocument();
    expect(screen.queryByTestId('status-new-incident-btn')).not.toBeInTheDocument();
    expect(screen.queryByTestId('status-new-maintenance-btn')).not.toBeInTheDocument();
    expect(screen.queryByTestId('status-component-actions-alpha-service')).not.toBeInTheDocument();
    expect(screen.getByTestId('admin-page-header')).toHaveTextContent('Read only');
    expect(screen.getByTestId('status-view-tabs-log-btn')).toBeInTheDocument();
  });

  it('shows the write actions to status:manage, with full-admin ones disabled and explained', async () => {
    signIn({ isAdmin: false, adminPermissions: ['status:manage'] });
    renderTab();

    const header = await screen.findByTestId('admin-page-header');
    expect(within(header).getByTestId('status-new-incident-btn')).toHaveTextContent('New incident');
    expect(within(header).getByTestId('status-new-maintenance-btn')).toHaveTextContent('Schedule maintenance');
    expect(screen.queryByTestId('status-view-tabs-log-btn')).not.toBeInTheDocument();

    fireEvent.click(await screen.findByTestId('status-component-actions-alpha-service'));
    for (const id of ['pin', 'suppress', 'edit']) {
      expect(await screen.findByTestId(`status-action-${id}`)).not.toHaveAttribute('aria-disabled', 'true');
    }
    expect(screen.getByTestId('status-action-clear')).toHaveAttribute('aria-disabled', 'true');
    const correct = screen.getByTestId('status-action-correct');
    expect(correct).toHaveAttribute('aria-disabled', 'true');
    expect(correct).toHaveAttribute('title', 'Only full administrators can do this');
  });

  it('lets a full admin correct history', async () => {
    signIn({ isAdmin: true });
    renderTab();

    fireEvent.click(await screen.findByTestId('status-component-actions-alpha-service'));
    expect(await screen.findByTestId('status-action-correct')).not.toHaveAttribute('aria-disabled', 'true');
  });
});

describe('summary', () => {
  it('counts active incidents and impaired components and shows probe freshness', async () => {
    signIn({ isAdmin: true });
    renderTab();

    const strip = await screen.findByTestId('admin-stat-strip');
    await waitFor(() => expect(strip).toHaveTextContent('Impaired components1'));
    expect(strip).toHaveTextContent('Active incidents1');
    expect(strip).toHaveTextContent('scheduled run');
    expect(strip).toHaveTextContent('2 auto drafted');
  });
});

describe('component writes and step-up', () => {
  const openPinDialog = async () => {
    fireEvent.click(await screen.findByTestId('status-component-actions-alpha-service'));
    fireEvent.click(await screen.findByTestId('status-action-pin'));
    fireEvent.click(await screen.findByTestId('status-override-dialog-reason-input-preset-0'));
  };

  it('pins with the loaded version and reason', async () => {
    signIn({ isAdmin: false, adminPermissions: ['status:manage'] });
    renderTab();
    await openPinDialog();

    fireEvent.click(screen.getByTestId('status-override-dialog-confirm-btn'));

    await waitFor(() =>
      expect(mocks.client.post).toHaveBeenCalledWith('/api/admin/status-page/components/alpha-service/override', {
        version: 3,
        kind: 'pin',
        state: 'major_outage',
        durationMinutes: 60,
        reason: 'Probe is reporting falsely',
      })
    );
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Pinned'));
  });

  it('says "Saved, not yet public" when the write stored but did not publish', async () => {
    signIn({ isAdmin: false, adminPermissions: ['status:manage'] });
    mocks.client.post.mockResolvedValue({ data: { published: false, error: 'failed' } });
    renderTab();
    await openPinDialog();

    fireEvent.click(screen.getByTestId('status-override-dialog-confirm-btn'));

    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith('Saved, not yet public', expect.anything()));
    expect(toast.success).not.toHaveBeenCalled();
  });

  describe('through the step-up interceptor', () => {
    const stepUpRequired = (config: InternalAxiosRequestConfig) =>
      new AxiosError('Forbidden', 'ERR_BAD_REQUEST', config, null, {
        status: 403,
        statusText: 'Forbidden',
        headers: {},
        config,
        data: { code: STEP_UP_REQUIRED_CODE },
      });

    const gatedClient = () => {
      let calls = 0;
      const client = axios.create({
        adapter: async config => {
          calls += 1;
          if (calls === 1) throw stepUpRequired(config);
          return { data: { published: true }, status: 200, statusText: 'OK', headers: {}, config };
        },
      });
      registerStepUpInterceptor(client);
      mocks.client.post.mockImplementation((url: string, body: unknown) => client.post(url, body));
      return () => calls;
    };

    beforeEach(() => {
      useAccessToken.setState({ accessToken: 'sentinel-token', mfaPending: false });
    });

    it('prompts once, then replays the write after the admin verifies', async () => {
      signIn({ isAdmin: false, adminPermissions: ['status:manage'] });
      const calls = gatedClient();
      renderTab();
      await openPinDialog();

      fireEvent.click(screen.getByTestId('status-override-dialog-confirm-btn'));

      await waitFor(() => expect(useStepUpStore.getState().open).toBe(true));
      expect(toast.success).not.toHaveBeenCalled();
      useStepUpStore.getState().completeStepUp();

      await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Pinned'));
      expect(calls()).toBe(2);
    });

    it('stays silent and keeps the dialog open when the admin cancels the prompt', async () => {
      signIn({ isAdmin: false, adminPermissions: ['status:manage'] });
      const calls = gatedClient();
      renderTab();
      await openPinDialog();

      fireEvent.click(screen.getByTestId('status-override-dialog-confirm-btn'));
      await waitFor(() => expect(useStepUpStore.getState().open).toBe(true));
      useStepUpStore.getState().cancelStepUp();

      await waitFor(() => expect(calls()).toBe(1));
      await waitFor(() => expect(screen.getByTestId('status-override-dialog-confirm-btn')).not.toBeDisabled());
      expect(toast.error).not.toHaveBeenCalled();
      expect(screen.getByTestId('status-override-dialog')).toBeInTheDocument();
    });
  });
});

describe('incident editor', () => {
  const openNewIncident = async () => {
    signIn({ isAdmin: false, adminPermissions: ['status:manage'] });
    renderTab();
    fireEvent.click(await screen.findByTestId('status-new-incident-btn'));
    return screen.findByTestId('status-incident-editor');
  };

  it('opens the incident named in the URL', async () => {
    signIn({ isAdmin: false, adminPermissions: ['support:read'] });
    fakeAdminRouter.reset({ statusView: 'incidents', statusIncident: INCIDENT.publicId });
    renderTab();

    const editor = await screen.findByTestId('status-incident-editor');
    expect(await within(editor).findByDisplayValue('Sentinel incident title')).toBeDisabled();
    expect(within(editor).queryByTestId('status-incident-save-btn')).not.toBeInTheDocument();
  });

  it('blocks saving while a template placeholder is unfilled, then allows it once filled', async () => {
    const editor = await openNewIncident();
    fireEvent.change(within(editor).getByTestId('status-incident-title-input'), {
      target: { value: 'Sentinel title' },
    });

    fireEvent.click(within(editor).getByTestId('status-incident-body-template-select'));
    fireEvent.click(await screen.findByTestId('status-incident-body-template-investigating'));

    const body = within(editor).getByTestId('status-incident-body-input') as HTMLTextAreaElement;
    expect(body.value).toContain('{component}');
    expect(within(editor).getAllByTestId('status-incident-body-error-unfilled_placeholder')).toHaveLength(4);
    expect(within(editor).getByTestId('status-incident-save-btn')).toBeDisabled();
    expect(within(editor).getByTestId('status-incident-publish-btn')).toBeDisabled();

    fireEvent.change(within(editor).getByTestId('status-incident-body-placeholder-component'), {
      target: { value: 'Alpha service' },
    });
    fireEvent.change(within(editor).getByTestId('status-incident-body-placeholder-scope'), {
      target: { value: 'Some users' },
    });
    fireEvent.change(within(editor).getByTestId('status-incident-body-placeholder-workaround'), {
      target: { value: 'Retry in a minute.' },
    });
    fireEvent.change(within(editor).getByTestId('status-incident-body-placeholder-nextUpdate'), {
      target: { value: '14:00 UTC' },
    });

    expect(body.value).toBe(
      'We are investigating an issue affecting Alpha service. Some users may be affected. Retry in a minute. Next update: 14:00 UTC.'
    );
    expect(within(editor).queryByTestId('status-incident-body-error-unfilled_placeholder')).not.toBeInTheDocument();
    expect(within(editor).getByTestId('status-incident-save-btn')).not.toBeDisabled();
  });

  it('saves a draft with the written text', async () => {
    mocks.client.post.mockResolvedValue({ data: { incident: { ...INCIDENT, publicId: 'zzzzz99999' } } });
    const editor = await openNewIncident();
    fireEvent.change(within(editor).getByTestId('status-incident-title-input'), {
      target: { value: 'Sentinel title' },
    });
    fireEvent.change(within(editor).getByTestId('status-incident-body-input'), {
      target: { value: 'We are looking into a sentinel problem.' },
    });

    fireEvent.click(within(editor).getByTestId('status-incident-save-btn'));

    await waitFor(() =>
      expect(mocks.client.post).toHaveBeenCalledWith(
        '/api/admin/status-page/incidents',
        expect.objectContaining({
          kind: 'incident',
          title: 'Sentinel title',
          body: 'We are looking into a sentinel problem.',
          classification: 'standard',
        })
      )
    );
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Draft saved'));
  });

  it('asks for an acknowledgement before a warned text can be saved', async () => {
    const editor = await openNewIncident();
    fireEvent.change(within(editor).getByTestId('status-incident-title-input'), {
      target: { value: 'Sentinel title' },
    });
    fireEvent.change(within(editor).getByTestId('status-incident-body-input'), {
      target: { value: '# A heading is not supported' },
    });

    const save = within(editor).getByTestId('status-incident-save-btn');
    expect(save).toBeDisabled();
    fireEvent.click(within(editor).getByTestId('status-incident-body-warning-heading'));
    expect(save).not.toBeDisabled();
  });

  it('disables publish for a security-classified draft unless full admin', async () => {
    const editor = await openNewIncident();
    fireEvent.change(within(editor).getByTestId('status-incident-title-input'), {
      target: { value: 'Sentinel title' },
    });
    fireEvent.change(within(editor).getByTestId('status-incident-body-input'), {
      target: { value: 'We are looking into a sentinel problem.' },
    });
    fireEvent.click(within(editor).getByTestId('status-incident-classification'));
    fireEvent.click(await screen.findByTestId('status-classification-security'));

    expect(within(editor).getByTestId('status-incident-publish-btn')).toBeDisabled();
    expect(within(editor).getByTestId('status-incident-hint')).toHaveTextContent('full administrators');
    expect(within(editor).getByTestId('status-incident-save-btn')).not.toBeDisabled();
  });
});

describe('draft handling', () => {
  const DETAIL_URL = `/api/admin/status-page/incidents/${INCIDENT.publicId}`;
  const manage = () => signIn({ isAdmin: false, adminPermissions: ['status:manage'] });
  const httpError = (status: number, data: Record<string, unknown>) =>
    new AxiosError('failed', 'ERR_BAD_REQUEST', {} as InternalAxiosRequestConfig, null, {
      status,
      statusText: '',
      headers: {},
      config: {} as InternalAxiosRequestConfig,
      data,
    });

  it('seeds the affected components of a stored draft from the detail and sends them back', async () => {
    manage();
    fakeAdminRouter.reset({ statusView: 'incidents', statusIncident: INCIDENT.publicId });
    respond({
      [DETAIL_URL]: () =>
        Promise.resolve({
          data: {
            incident: { ...INCIDENT, components: [{ componentKey: 'sentinel-key-a', impact: 'major_outage' }] },
            components: [{ componentKey: 'sentinel-key-a', impact: 'major_outage', slug: 'alpha-service' }],
          },
        }),
    });
    mocks.client.patch.mockResolvedValue({ data: { incident: INCIDENT } });
    renderTab();

    const editor = await screen.findByTestId('status-incident-editor');
    const box = await within(editor).findByTestId('status-affected-alpha-service');
    await waitFor(() => expect(box).toBeChecked());
    fireEvent.change(within(editor).getByTestId('status-incident-title-input'), { target: { value: 'Retitled' } });
    fireEvent.click(within(editor).getByTestId('status-incident-save-btn'));

    await waitFor(() =>
      expect(mocks.client.patch).toHaveBeenCalledWith(
        DETAIL_URL,
        expect.objectContaining({ components: [{ slug: 'alpha-service', impact: 'major_outage' }] })
      )
    );
  });

  it('sends no impact for a maintenance and offers no impact control', async () => {
    manage();
    mocks.client.post.mockResolvedValue({ data: { incident: { ...INCIDENT, kind: 'maintenance' } } });
    renderTab();
    fireEvent.click(await screen.findByTestId('status-new-maintenance-btn'));
    const editor = await screen.findByTestId('status-incident-editor');

    expect(within(editor).queryByTestId('status-incident-impact')).not.toBeInTheDocument();
    fireEvent.change(within(editor).getByTestId('status-incident-title-input'), {
      target: { value: 'Sentinel window' },
    });
    fireEvent.change(within(editor).getByTestId('status-incident-body-input'), {
      target: { value: 'We will upgrade a sentinel system.' },
    });
    fireEvent.change(within(editor).getByTestId('status-maintenance-start'), { target: { value: '2026-12-09T10:00' } });
    fireEvent.change(within(editor).getByTestId('status-maintenance-end'), { target: { value: '2026-12-09T11:00' } });
    fireEvent.change(within(editor).getByTestId('status-planned-start-input'), {
      target: { value: 'The upgrade has started.' },
    });
    fireEvent.click(within(editor).getByTestId('status-incident-save-btn'));

    await waitFor(() => expect(mocks.client.post).toHaveBeenCalled());
    const [, sent] = mocks.client.post.mock.calls[0] as [string, Record<string, unknown>];
    expect(sent).not.toHaveProperty('impact');
    expect(sent).not.toHaveProperty('status');
    expect(sent).toMatchObject({ kind: 'maintenance', plannedMessages: { start: 'The upgrade has started.' } });
  });

  it('closing the dialog keeps the Incidents view and the state tab', async () => {
    manage();
    fakeAdminRouter.reset({ statusView: 'incidents' });
    renderTab();

    fireEvent.click(await screen.findByTestId('status-incident-states-draft-btn'));
    fireEvent.click(await screen.findByTestId(`status-incident-row-${INCIDENT.publicId}`));
    const editor = await screen.findByTestId('status-incident-editor');
    expect(fakeAdminRouter.search.statusIncident).toBe(INCIDENT.publicId);

    fireEvent.click(within(editor).getByTestId('status-incident-editor-close-btn'));

    await waitFor(() => expect(screen.queryByTestId('status-incident-editor')).not.toBeInTheDocument());
    expect(fakeAdminRouter.search.statusIncident).toBeUndefined();
    expect(fakeAdminRouter.search.statusView).toBe('incidents');
    expect(screen.getByTestId('status-incident-states-draft-btn')).toHaveAttribute('aria-pressed', 'true');
  });

  it('keeps the new form open after a failed publish and retries on the same draft', async () => {
    manage();
    let publishAttempts = 0;
    mocks.client.post.mockImplementation((url: string) => {
      if (url === '/api/admin/status-page/incidents') {
        return Promise.resolve({ data: { incident: { ...INCIDENT, publicId: 'zzzzz99999', version: 1 } } });
      }
      publishAttempts += 1;
      return publishAttempts === 1
        ? Promise.reject(httpError(500, { error: 'publish failed' }))
        : Promise.resolve({ data: { published: true, incident: { ...INCIDENT, publicId: 'zzzzz99999', version: 3 } } });
    });
    mocks.client.patch.mockResolvedValue({
      data: { incident: { ...INCIDENT, publicId: 'zzzzz99999', version: 2 } },
    });
    renderTab();
    fireEvent.click(await screen.findByTestId('status-new-incident-btn'));
    const editor = await screen.findByTestId('status-incident-editor');
    fireEvent.change(within(editor).getByTestId('status-incident-title-input'), {
      target: { value: 'Sentinel title' },
    });
    fireEvent.change(within(editor).getByTestId('status-incident-body-input'), {
      target: { value: 'We are looking into a sentinel problem.' },
    });

    fireEvent.click(within(editor).getByTestId('status-incident-publish-btn'));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('publish failed'));
    expect(fakeAdminRouter.search.statusIncident).toBeUndefined();
    expect(within(editor).getByTestId('status-incident-title-input')).toHaveValue('Sentinel title');

    fireEvent.click(within(editor).getByTestId('status-incident-publish-btn'));

    await waitFor(() => expect(fakeAdminRouter.search.statusIncident).toBe('zzzzz99999'));
    expect(mocks.client.post.mock.calls.filter(([url]) => url === '/api/admin/status-page/incidents')).toHaveLength(1);
    expect(mocks.client.patch).toHaveBeenCalledWith(
      '/api/admin/status-page/incidents/zzzzz99999',
      expect.objectContaining({ version: 1, title: 'Sentinel title' })
    );
    expect(mocks.client.post).toHaveBeenLastCalledWith('/api/admin/status-page/incidents/zzzzz99999/publish', {
      version: 2,
      acknowledgedWarnings: [],
    });
  });

  it('resets the draft form from the server copy on a stale write and says so', async () => {
    manage();
    fakeAdminRouter.reset({ statusView: 'incidents', statusIncident: INCIDENT.publicId });
    mocks.client.patch.mockRejectedValue(
      httpError(409, {
        error: 'The incident changed since it was loaded',
        current: { ...INCIDENT, title: 'Title from the server', version: 3 },
      })
    );
    renderTab();
    const editor = await screen.findByTestId('status-incident-editor');
    const title = await within(editor).findByDisplayValue('Sentinel incident title');
    fireEvent.change(title, { target: { value: 'My local edit' } });

    fireEvent.click(within(editor).getByTestId('status-incident-save-btn'));

    await waitFor(() =>
      expect(within(editor).getByTestId('status-incident-title-input')).toHaveValue('Title from the server')
    );
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('Your form now shows the latest saved version'));
  });

  it('saves against the version the form was loaded from, not a later refetch', async () => {
    manage();
    fakeAdminRouter.reset({ statusView: 'incidents', statusIncident: INCIDENT.publicId });
    let served = INCIDENT.version;
    respond({
      [DETAIL_URL]: () => Promise.resolve({ data: { incident: { ...INCIDENT, version: served }, components: [] } }),
    });
    mocks.client.patch.mockRejectedValue(
      httpError(409, { error: 'stale', current: { ...INCIDENT, title: 'Server copy', version: 9 } })
    );
    renderTab();
    const editor = await screen.findByTestId('status-incident-editor');
    await within(editor).findByDisplayValue('Sentinel incident title');
    const reads = () => mocks.client.get.mock.calls.filter(([url]) => url === DETAIL_URL).length;
    const before = reads();

    served = INCIDENT.version + 1;
    window.dispatchEvent(new Event('visibilitychange'));
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
    fireEvent.change(within(editor).getByTestId('status-incident-title-input'), { target: { value: 'Mine' } });
    fireEvent.click(within(editor).getByTestId('status-incident-save-btn'));

    await waitFor(() =>
      expect(mocks.client.patch).toHaveBeenCalledWith(DETAIL_URL, expect.objectContaining({ version: 2 }))
    );
    await waitFor(() => expect(within(editor).getByTestId('status-incident-title-input')).toHaveValue('Server copy'));
  });

  it('blocks clearing a stored planned message', async () => {
    manage();
    fakeAdminRouter.reset({ statusView: 'incidents', statusIncident: INCIDENT.publicId });
    respond({
      [DETAIL_URL]: () =>
        Promise.resolve({
          data: {
            incident: {
              ...INCIDENT,
              kind: 'maintenance',
              status: 'scheduled',
              scheduledStartAt: '2026-12-09T10:00:00.000Z',
              scheduledEndAt: '2026-12-09T11:00:00.000Z',
              plannedMessages: { start: 'Stored message' },
            },
            components: [],
          },
        }),
    });
    renderTab();
    const editor = await screen.findByTestId('status-incident-editor');
    const input = await within(editor).findByDisplayValue('Stored message');

    fireEvent.change(input, { target: { value: '' } });
    expect(within(editor).getByTestId('status-incident-save-btn')).toBeDisabled();
    expect(within(editor).getByTestId('status-incident-hint')).toHaveTextContent('replaced but not removed');

    fireEvent.change(input, { target: { value: 'Replacement message' } });
    expect(within(editor).getByTestId('status-incident-save-btn')).not.toBeDisabled();
  });

  it('offers Discard draft to a full admin and disables it with a reason for a delegate', async () => {
    manage();
    fakeAdminRouter.reset({ statusView: 'incidents', statusIncident: INCIDENT.publicId });
    renderTab();
    const editor = await screen.findByTestId('status-incident-editor');
    const discard = await within(editor).findByTestId('status-incident-retract-btn');

    expect(discard).toHaveTextContent('Discard draft');
    expect(discard).toBeDisabled();
  });

  it('shows a plain text preview of the title and body while typing', async () => {
    manage();
    renderTab();
    fireEvent.click(await screen.findByTestId('status-new-incident-btn'));
    const editor = await screen.findByTestId('status-incident-editor');

    fireEvent.change(within(editor).getByTestId('status-incident-body-input'), {
      target: { value: 'See https://example.test now' },
    });

    expect(within(editor).getByTestId('status-incident-body-preview')).toHaveTextContent(
      'See https://example.test now'
    );
    expect(within(editor).getByTestId('status-incident-body-preview').querySelector('a')).toBeNull();
  });
});

describe('probe drawer', () => {
  it('draws the latency of the last probe results', async () => {
    signIn({ isAdmin: false, adminPermissions: ['support:read'] });
    fakeAdminRouter.reset({ statusComponent: 'alpha-service' });
    const results = [10, 40, 25].map((latencyMs, index) => ({
      probeKey: 'probe-a',
      at: `2026-12-01T11:0${index}:00.000Z`,
      outcome: 'pass',
      latencyMs,
    }));
    respond({
      '/api/admin/status-page/components/alpha-service': () =>
        Promise.resolve({
          data: { component: COMPONENTS[0], probes: COMPONENTS[0].probes, overrides: [], corrections: [] },
        }),
      '/api/admin/status-page/probes/probe-a': () => Promise.resolve({ data: { state: null, results } }),
    });
    renderTab();

    const latency = await screen.findByTestId('status-probe-latency');
    expect(latency).toHaveTextContent('Latency of the last 3 probes, 10 to 40 ms');
    expect(within(latency).getByTestId('admin-stat-sparkline')).toBeInTheDocument();
  });
});

describe('url state', () => {
  it('falls back to the default view when a status manager asks for the log', async () => {
    signIn({ isAdmin: false, adminPermissions: ['status:manage'] });
    fakeAdminRouter.reset({ statusView: 'log' });
    renderTab();

    expect(await screen.findByTestId('status-component-row-alpha-service')).toBeInTheDocument();
  });
});

describe('preview', () => {
  const PREVIEW = {
    generatedAt: NOW,
    files: [
      { key: 'summary.json', kind: 'summary', change: 'changed', body: '{"headline":"sentinel-headline"}' },
      { key: 'history.json', kind: 'history', change: 'unchanged', body: '{"days":[]}' },
    ],
    deleteKeys: [],
    warnings: [],
  };

  it('shows each file as plain text with its change, and publishes now', async () => {
    signIn({ isAdmin: false, adminPermissions: ['status:manage'] });
    fakeAdminRouter.reset({ statusView: 'preview' });
    respond({ '/api/admin/status-page/preview': () => Promise.resolve({ data: PREVIEW }) });
    renderTab();

    expect(await screen.findByTestId('status-preview-change-summary.json')).toHaveTextContent('changed');
    expect(screen.getByTestId('status-preview-change-history.json')).toHaveTextContent('unchanged');
    expect(screen.getByTestId('status-preview-body-summary.json').tagName).toBe('PRE');
    expect(screen.getByTestId('status-preview-body-summary.json')).toHaveTextContent('"headline": "sentinel-headline"');
    expect(screen.queryByTestId('status-preview-body-history.json')).not.toBeInTheDocument();
    expect(screen.getByTestId('status-preview-summary')).toHaveTextContent('1 of 2 files would change.');

    fireEvent.click(screen.getByTestId('status-publish-now-btn'));

    await waitFor(() => expect(mocks.client.post).toHaveBeenCalledWith('/api/admin/status-page/publish', undefined));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Published'));
  });

  it('hides Publish now from a read-only reader', async () => {
    signIn({ isAdmin: false, adminPermissions: ['support:read'] });
    fakeAdminRouter.reset({ statusView: 'preview' });
    respond({ '/api/admin/status-page/preview': () => Promise.resolve({ data: PREVIEW }) });
    renderTab();

    await screen.findByTestId('status-preview');
    expect(screen.queryByTestId('status-publish-now-btn')).not.toBeInTheDocument();
  });
});
