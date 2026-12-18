import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getThemeConfig } from '@client/app/utils/themes';
import { UndoToastProvider } from './shared';
import StatusPageTab from './StatusPageTab';

const { getMock, postMock, deleteMock } = vi.hoisted(() => ({
  getMock: vi.fn(),
  postMock: vi.fn(),
  deleteMock: vi.fn(),
}));
vi.mock('@client/app/contexts/ApiContext', () => ({ api: { get: getMock, post: postMock, delete: deleteMock } }));
const user = vi.hoisted(() => ({
  currentUser: { isAdmin: false, adminPermissions: ['status:manage'] } as {
    isAdmin: boolean;
    adminPermissions?: string[];
  },
}));
vi.mock('@client/app/contexts/UserContext', () => ({ useUser: () => ({ currentUser: user.currentUser }) }));

const theme = extendTheme({ ...getThemeConfig() });
const BASE = '/api/admin/status-page';
const ID = 'abc1234567';

const incident = (overrides: Record<string, unknown> = {}) => ({
  publicId: ID,
  kind: 'incident',
  published: false,
  source: 'admin',
  classification: 'standard',
  title: 'Slow chat',
  status: 'investigating',
  impact: 'minor',
  components: [],
  startedAt: '2026-12-04T10:00:00.000Z',
  updates: [
    {
      updateId: 'u_first',
      at: '2026-12-04T10:00:00.000Z',
      status: 'investigating',
      body: 'We are looking into slow chat.',
      authorId: 'a',
      editHistory: [],
    },
  ],
  internalNotes: [],
  version: 1,
  createdBy: 'a',
  createdAt: '2026-12-04T10:00:00.000Z',
  updatedAt: '2026-12-04T10:00:00.000Z',
  ...overrides,
});

const component = (overrides: Record<string, unknown> = {}) => ({
  key: 'chat',
  publicSlug: 'chat',
  source: 'core',
  name: 'Chat',
  group: 'core',
  order: 1,
  visibility: 'public',
  monitoring: 'probed',
  externallyMonitored: false,
  probeKeys: ['chat.http'],
  version: 3,
  probes: [{ probeKey: 'chat.http', state: 'operational', fails: 0, degradeds: 0, passes: 5, lastErrorClass: null }],
  overrides: [],
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  ...overrides,
});

const overview = {
  generatedAt: '2026-12-04T10:05:00.000Z',
  tickMode: 'scheduled',
  run: null,
  published: { seq: 4, generatedAt: '2026-12-04T10:00:00.000Z', publishedAt: '2026-12-04T10:00:00.000Z', error: null },
  incidents: { active: 1, drafts: 2, autoDrafts: 1, scheduledMaintenance: 0 },
  components: { total: 1, byVisibility: { public: 1 }, byMonitoring: { probed: 1 } },
  overrides: [],
};

const opsSignals = {
  generatedAt: '2026-12-04T10:05:00.000Z',
  queues: {
    items: [
      {
        label: 'image-generation',
        displayName: 'Image generation',
        application: 'Images',
        deployed: true,
        deadLetters: 3,
        oldestAgeSec: 7200,
      },
    ],
  },
  ecs: { items: [{ label: 'chat-completion', running: 1, desired: 2, pending: 1, rolloutState: 'COMPLETED' }] },
  breakers: { items: [{ name: 'github', scope: 'integration', state: 'open', mode: 'auto', detail: 'Retry later.' }] },
  alarms: { items: [{ name: 'dlq-x-messages', since: '2026-12-04T09:00:00.000Z' }], total: 4 },
  crons: {
    items: [
      {
        name: 'creditHoldSweep',
        status: 'failing',
        intervalSec: 900,
        lastStartedAt: null,
        lastSucceededAt: '2026-12-04T09:00:00.000Z',
        lastFailedAt: '2026-12-04T10:00:00.000Z',
        lastErrorClass: 'MongoServerError',
      },
    ],
  },
  external: { items: [], error: 'External check history could not be read' },
  externalNow: {
    reading: 'down',
    checkedAt: '2026-12-04T10:04:30.000Z',
    since: '2026-12-04T10:00:00.000Z',
    webAppState: 'operational',
    disagrees: true,
  },
};

const databaseView = {
  generatedAt: '2026-12-04T10:05:00.000Z',
  connected: true,
  hosting: 'mongodb_cloud',
  ping: { value: { samplesMs: [2.1, 1.8, 2.4], medianMs: 2.1 } },
  topology: {
    value: {
      kind: 'replica_set',
      setName: 'rs0',
      primary: 'a.example.mongodb.net:27017',
      members: [
        { host: 'a.example.mongodb.net:27017', role: 'primary' },
        { host: 'b.example.mongodb.net:27017', role: 'secondary' },
      ],
    },
  },
  size: { value: null, error: 'Database size could not be read' },
  driver: {
    name: 'nodejs|Mongoose',
    version: '6.20.0',
    odmVersion: '8.24.8',
    serverVersion: '7.0.12',
    srv: true,
    tls: true,
    retryWrites: true,
    retryReads: true,
    readPreference: 'primary',
    writeConcern: null,
    minPoolSize: 0,
    maxPoolSize: 2,
    serverSelectionTimeoutMS: 30000,
    compressors: [],
  },
  checks: [
    { key: 'connection', label: 'Connection', state: 'pass', detail: 'Connected' },
    { key: 'tls', label: 'TLS', state: 'pass', detail: 'On' },
  ],
  atlas: {
    state: 'ok',
    fetchedAt: '2026-12-04T10:04:00.000Z',
    stale: false,
    cluster: {
      name: 'Cluster0',
      state: 'IDLE',
      paused: false,
      version: '7.0.12',
      tier: 'M30',
      clusterType: 'REPLICASET',
    },
    members: [{ host: 'a.example.mongodb.net:27017', role: 'primary', version: '7.0.12' }],
    metrics: {
      value: [{ key: 'cpu', label: 'Process CPU', value: 12.5, units: 'PERCENT', at: '2026-12-04T10:03:00.000Z' }],
    },
    alerts: {
      value: [
        {
          id: 'al1',
          eventType: 'OUTSIDE_METRIC_THRESHOLD',
          metric: 'CONNECTIONS',
          createdAt: '2026-12-04T09:00:00.000Z',
        },
      ],
    },
    backup: { value: { latestAt: '2026-12-04T06:00:00.000Z', status: 'completed', type: 'scheduled' } },
    previewDatabases: { value: ['pr9', 'pr12'] },
  },
};

let current = incident();
let tickMode = 'scheduled';
let components: unknown[] = [component()];

const mockGets = (rows: () => unknown[] = () => [current]) =>
  getMock.mockImplementation(async (url: string) => {
    if (url === `${BASE}/overview`) return { data: { ...overview, tickMode } };
    if (url === `${BASE}/incidents`) return { data: { incidents: rows() } };
    if (url === `${BASE}/incidents/${ID}`) return { data: { incident: current, components: [] } };
    if (url === `${BASE}/components`) return { data: { components } };
    if (url === `${BASE}/ops-signals`) return { data: opsSignals };
    if (url === `${BASE}/database`) return { data: databaseView };
    throw new Error(`unexpected GET ${url}`);
  });

function renderTab() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <CssVarsProvider theme={theme}>
        <UndoToastProvider>
          <StatusPageTab />
        </UndoToastProvider>
      </CssVarsProvider>
    </QueryClientProvider>
  );
}

const axiosError = (status: number, data: unknown) =>
  Object.assign(new Error('fail'), { isAxiosError: true, response: { status, data } });

beforeEach(() => {
  user.currentUser = { isAdmin: false, adminPermissions: ['status:manage'] };
  current = incident();
  tickMode = 'scheduled';
  components = [component()];
  getMock.mockReset();
  postMock.mockReset();
  deleteMock.mockReset();
  mockGets();
});

describe('StatusPageTab', () => {
  it('shows the key numbers, incidents and components', async () => {
    current = incident({ published: true });
    renderTab();

    expect(await screen.findByTestId(`status-incident-row-${ID}`)).toHaveTextContent('Slow chat');
    expect(screen.getByTestId(`status-incident-state-${ID}`)).toHaveTextContent('Investigating');
    expect(await screen.findByTestId('status-component-row-chat')).toHaveTextContent('Operational');
    const tiles = screen.getAllByTestId('admin-stat-tile').map(tile => tile.textContent ?? '');
    expect(tiles[0]).toContain('1');
    expect(tiles[1]).toContain('1 auto drafts');
  });

  it('lets a status:manage delegate run an incident from draft to resolution', async () => {
    renderTab();

    // Draft
    postMock.mockResolvedValueOnce({ data: { incident: current } });
    fireEvent.click(await screen.findByTestId('status-new-incident-btn'));
    expect(screen.getByTestId('status-incident-create-dialog-confirm-btn')).toBeDisabled();
    fireEvent.change(screen.getByTestId('status-incident-create-dialog-title'), { target: { value: 'Slow chat' } });
    fireEvent.change(screen.getByTestId('status-incident-create-dialog-body'), {
      target: { value: 'We are looking into slow chat.' },
    });
    fireEvent.click(screen.getByTestId('status-incident-create-dialog-confirm-btn'));
    await waitFor(() =>
      expect(postMock).toHaveBeenCalledWith(`${BASE}/incidents`, {
        kind: 'incident',
        title: 'Slow chat',
        body: 'We are looking into slow chat.',
        impact: 'minor',
        components: [],
        acknowledgedWarnings: undefined,
      })
    );
    expect(await screen.findByTestId('status-notice')).toHaveTextContent('Draft saved');

    // Publish, from the incident detail the draft opened
    current = incident({ published: true, version: 2 });
    postMock.mockResolvedValueOnce({ data: { incident: current, published: true } });
    fireEvent.click(await screen.findByTestId('status-incident-detail-publish-btn'));
    fireEvent.click(await screen.findByTestId('status-incident-publish-dialog-confirm-btn'));
    await waitFor(() => expect(postMock).toHaveBeenCalledWith(`${BASE}/incidents/${ID}/publish`, { version: 1 }));
    expect(await screen.findByTestId('status-notice')).toHaveTextContent('Incident published.');

    // Update
    postMock.mockResolvedValueOnce({ data: { incident: incident({ published: true, version: 3 }), published: true } });
    fireEvent.click(await screen.findByTestId('status-incident-detail-update-btn'));
    fireEvent.click(await screen.findByTestId('status-incident-update-dialog-status-identified'));
    fireEvent.change(screen.getByTestId('status-incident-update-dialog-body'), {
      target: { value: 'We found the cause.' },
    });
    fireEvent.click(screen.getByTestId('status-incident-update-dialog-confirm-btn'));
    await waitFor(() =>
      expect(postMock).toHaveBeenCalledWith(`${BASE}/incidents/${ID}/updates`, {
        version: 2,
        status: 'identified',
        body: 'We found the cause.',
        acknowledgedWarnings: undefined,
      })
    );

    // Resolve
    current = incident({ published: true, version: 3, status: 'identified' });
    await screen.findByTestId('status-notice');
    postMock.mockResolvedValueOnce({
      data: { incident: incident({ published: true, status: 'resolved' }), published: true },
    });
    fireEvent.click(await screen.findByTestId('status-incident-detail-resolve-btn'));
    fireEvent.change(await screen.findByTestId('status-incident-resolve-dialog-body'), {
      target: { value: 'Chat is fast again.' },
    });
    fireEvent.click(screen.getByTestId('status-incident-resolve-dialog-confirm-btn'));
    await waitFor(() =>
      expect(postMock).toHaveBeenCalledWith(`${BASE}/incidents/${ID}/resolve`, {
        version: expect.any(Number),
        body: 'Chat is fast again.',
        acknowledgedWarnings: undefined,
      })
    );
  });

  it('shows text warnings and resends with them acknowledged', async () => {
    current = incident({ published: true });
    renderTab();

    postMock.mockRejectedValueOnce(
      axiosError(400, {
        code: 'status_text_warnings',
        warnings: [{ code: 'mentions_vendor', message: 'Names a vendor' }],
      })
    );
    postMock.mockResolvedValueOnce({ data: { incident: current, published: true } });
    fireEvent.click(await screen.findByTestId(`status-incident-actions-${ID}`));
    fireEvent.click(await screen.findByTestId(`status-incident-update-${ID}`));
    fireEvent.change(await screen.findByTestId('status-incident-update-dialog-body'), {
      target: { value: 'Vendor down.' },
    });
    fireEvent.click(screen.getByTestId('status-incident-update-dialog-confirm-btn'));

    expect(await screen.findByTestId('status-incident-update-dialog-warnings')).toHaveTextContent('Names a vendor');
    expect(screen.getByTestId('status-incident-update-dialog-confirm-btn')).toBeDisabled();
    fireEvent.click(screen.getByTestId('status-incident-update-dialog-warnings-ack'));
    fireEvent.click(screen.getByTestId('status-incident-update-dialog-confirm-btn'));

    await waitFor(() =>
      expect(postMock).toHaveBeenLastCalledWith(
        `${BASE}/incidents/${ID}/updates`,
        expect.objectContaining({ acknowledgedWarnings: ['mentions_vendor'] })
      )
    );
  });

  it('explains a stale version in the dialog', async () => {
    current = incident({ published: true });
    renderTab();

    postMock.mockRejectedValueOnce(axiosError(409, { error: 'The incident changed since it was loaded' }));
    fireEvent.click(await screen.findByTestId(`status-incident-actions-${ID}`));
    fireEvent.click(await screen.findByTestId(`status-incident-note-${ID}`));
    fireEvent.change(await screen.findByTestId('status-incident-note-dialog-body'), {
      target: { value: 'Paged on-call.' },
    });
    fireEvent.click(screen.getByTestId('status-incident-note-dialog-confirm-btn'));

    expect(await screen.findByTestId('status-incident-note-dialog-error')).toHaveTextContent(
      'changed since you opened it'
    );
  });

  it('says when a write was saved but the public page did not update', async () => {
    current = incident({ published: true });
    renderTab();

    postMock.mockResolvedValueOnce({ data: { incident: current, published: false, error: 'busy' } });
    fireEvent.click(await screen.findByTestId(`status-incident-actions-${ID}`));
    fireEvent.click(await screen.findByTestId(`status-incident-update-${ID}`));
    fireEvent.change(await screen.findByTestId('status-incident-update-dialog-body'), {
      target: { value: 'Still on it.' },
    });
    fireEvent.click(screen.getByTestId('status-incident-update-dialog-confirm-btn'));

    expect(await screen.findByTestId('status-notice')).toHaveTextContent('did not update');
  });

  it('names the failing probe and its error on the Probes chip', async () => {
    components = [
      component({
        probes: [
          { probeKey: 'chat.http', state: 'operational', fails: 0, degradeds: 0, passes: 5, lastErrorClass: null },
          {
            probeKey: 'provider.openai',
            state: 'major_outage',
            fails: 2,
            degradeds: 0,
            passes: 0,
            lastErrorClass: 'key_rejected',
          },
        ],
      }),
    ];
    renderTab();

    const chip = await screen.findByTestId('status-component-probes-chat');
    expect(chip).toHaveTextContent('Major outage');
    fireEvent.mouseOver(chip);
    expect(await screen.findByRole('tooltip')).toHaveTextContent('provider.openai: Key rejected');
  });

  it('leaves the Probes chip without a tooltip while every probe is operational', async () => {
    renderTab();

    expect(await screen.findByTestId('status-component-row-chat')).toHaveTextContent('Operational');
    expect(screen.queryByTestId('status-component-probes-chat')).toBeNull();
  });

  it('pins a component state with a reason', async () => {
    renderTab();

    postMock.mockResolvedValueOnce({ data: { component: component(), published: true } });
    fireEvent.click(await screen.findByTestId('status-component-actions-chat'));
    fireEvent.click(await screen.findByTestId('status-component-pin-chat'));
    const dialog = await screen.findByTestId('status-component-pin-dialog');
    fireEvent.click(within(dialog).getByTestId('status-component-pin-dialog-state-major_outage'));
    expect(within(dialog).getByTestId('status-component-pin-dialog-preview')).toHaveTextContent('Major outage');
    fireEvent.click(screen.getByTestId('status-component-pin-dialog-reason-input-preset-0'));
    fireEvent.click(screen.getByTestId('status-component-pin-dialog-confirm-btn'));

    await waitFor(() =>
      expect(postMock).toHaveBeenCalledWith(`${BASE}/components/chat/override`, {
        version: 3,
        kind: 'pin',
        state: 'major_outage',
        durationMinutes: 60,
        reason: 'Confirmed outage the probes miss',
      })
    );
    expect(await screen.findByTestId('status-notice')).toHaveTextContent('Component pinned.');
  });

  it('keeps retract for full admins', async () => {
    current = incident({ published: true });
    renderTab();

    fireEvent.click(await screen.findByTestId(`status-incident-actions-${ID}`));
    expect(await screen.findByTestId(`status-incident-retract-${ID}`)).toHaveAttribute('aria-disabled', 'true');
  });

  it('leaves a support reader with the page read-only', async () => {
    user.currentUser = { isAdmin: false, adminPermissions: ['support:read'] };
    current = incident({ published: true });
    renderTab();

    expect(await screen.findByTestId('status-new-incident-btn')).toBeDisabled();
    expect(screen.getByTestId('status-publish-now-btn')).toBeDisabled();
    expect(await screen.findByTestId(`status-incident-actions-${ID}`)).toBeDisabled();
    expect(await screen.findByTestId('status-component-actions-chat')).toBeDisabled();
  });

  describe('Run checks now', () => {
    it('is absent where checks run on a schedule', async () => {
      renderTab();
      expect(await screen.findByTestId('status-publish-now-btn')).toBeInTheDocument();
      await screen.findByTestId('status-component-row-chat');
      expect(screen.queryByTestId('status-run-checks-btn')).toBeNull();
    });

    it('runs the checks where the tick is manual, disabled while the run is pending', async () => {
      tickMode = 'manual';
      let finish: (value: unknown) => void = () => undefined;
      postMock.mockImplementation(() => new Promise(resolve => (finish = resolve)));
      renderTab();

      const button = await screen.findByTestId('status-run-checks-btn');
      fireEvent.click(button);
      await waitFor(() => expect(button).toBeDisabled());
      expect(postMock).toHaveBeenCalledWith(`${BASE}/run-checks`);
      finish({ data: { ran: true, probesRun: 5, published: true, publishError: null } });
      expect(await screen.findByText('Checks ran: 5 probes, page published.')).toBeInTheDocument();
    });

    it('tells the admin when to retry a refused run', async () => {
      tickMode = 'manual';
      postMock.mockRejectedValue(
        Object.assign(axiosError(429, { reason: 'busy', retryAfterSeconds: 55 }), {
          response: { status: 429, data: { reason: 'busy', retryAfterSeconds: 55 }, headers: { 'retry-after': '40' } },
        })
      );
      renderTab();

      fireEvent.click(await screen.findByTestId('status-run-checks-btn'));
      expect(await screen.findByText('A run is in progress or just finished; try again in 40s.')).toBeInTheDocument();
    });

    const refusedWith = (status: number, data: object, headers: Record<string, string> = {}) =>
      Object.assign(axiosError(status, data), { response: { status, data, headers } });

    it.each([
      [
        'the route rate limiter',
        refusedWith(429, { error: 'Rate limit exceeded' }, { 'retry-after': '30' }),
        'Too many run requests; try again in 30s.',
      ],
      ['a disabled page', refusedWith(409, { reason: 'disabled' }), 'The status page is disabled, so no checks ran.'],
      [
        'a scheduled stage',
        refusedWith(409, { reason: 'manual_unavailable' }),
        'Checks run on a schedule here, so a manual run is not available.',
      ],
      [
        'a run that failed partway',
        refusedWith(500, { reason: 'run_failed', retryAfterSeconds: 60 }),
        'The check run failed before it finished, so the public page may not have updated; try again in 60s.',
      ],
    ])('names the cause for %s', async (_label, error, text) => {
      tickMode = 'manual';
      postMock.mockRejectedValue(error);
      renderTab();

      fireEvent.click(await screen.findByTestId('status-run-checks-btn'));
      expect(await screen.findByText(text)).toBeInTheDocument();
    });

    it.each([
      [
        'busy',
        'Checks ran: 1 probe, but the public page did not update (another publish was running). Use Publish now.',
      ],
      [
        'skipped',
        'Checks ran: 1 probe, but the public page did not update because the app URL is not an http(s) address.',
      ],
    ])('says why the page did not update when the publish was %s', async (publishError, text) => {
      tickMode = 'manual';
      postMock.mockResolvedValue({ data: { ran: true, probesRun: 1, published: false, publishError } });
      renderTab();

      fireEvent.click(await screen.findByTestId('status-run-checks-btn'));
      expect(await screen.findByText(text)).toBeInTheDocument();
    });
  });

  it('shows a support reader the ops signals view, loading it only once opened', async () => {
    user.currentUser = { isAdmin: false, adminPermissions: ['support:read'] };
    renderTab();

    await screen.findByTestId('status-component-row-chat');
    expect(getMock).not.toHaveBeenCalledWith(`${BASE}/ops-signals`);
    fireEvent.click(screen.getByTestId('status-tab-view-ops'));

    expect(await screen.findByTestId('status-ops-dlq-image-generation')).toHaveTextContent('3');
    expect(screen.getByTestId('status-ops-queues-row-image-generation')).toHaveTextContent('2.0h');
    expect(screen.getByTestId('status-ops-ecs-tasks-chat-completion')).toHaveTextContent('1 / 2');
    expect(screen.getByTestId('status-ops-breaker-integration-github')).toHaveTextContent('Open');
    expect(screen.getByTestId('status-ops-alarms-row-dlq-x-messages')).toBeInTheDocument();
    expect(screen.getByTestId('status-ops-cron-creditHoldSweep')).toHaveTextContent('Failing');
    expect(screen.getByTestId('status-ops-external-error')).toHaveTextContent('could not be read');
    expect(screen.getByTestId('status-ops-external-disagrees')).toHaveTextContent(
      'reads Down while the web app probes as operational'
    );
    expect(screen.queryByTestId('status-incidents-card')).not.toBeInTheDocument();
  });

  it('shows the Atlas section on a MongoDB Cloud connection', async () => {
    user.currentUser = { isAdmin: false, adminPermissions: ['status:manage', 'settings:manage'] };
    renderTab();

    await screen.findByTestId('status-component-row-chat');
    fireEvent.click(screen.getByTestId('status-tab-view-database'));

    expect(await screen.findByTestId('status-atlas-state')).toHaveTextContent('Connected');
    expect(screen.getByTestId('status-atlas-cluster')).toHaveTextContent('Cluster0');
    expect(screen.getByTestId('status-atlas-previews')).toHaveTextContent('pr9, pr12');
    expect(screen.getByTestId('status-atlas-metric-cpu')).toHaveTextContent('12.5%');
    expect(screen.getByTestId('status-atlas-alerts-table')).toHaveTextContent('OUTSIDE_METRIC_THRESHOLD');
    expect(screen.getByTestId('status-atlas-member-role-a.example.mongodb.net:27017')).toHaveTextContent('Primary');
  });

  it('hides the database view from a status manager without settings:manage', async () => {
    renderTab();

    await screen.findByTestId('status-component-row-chat');
    expect(screen.getByTestId('status-tab-view-ops')).toBeInTheDocument();
    expect(screen.queryByTestId('status-tab-view-database')).not.toBeInTheDocument();
    expect(getMock).not.toHaveBeenCalledWith(`${BASE}/database`);
  });

  it('shows a settings manager the database view, loading it only once opened', async () => {
    user.currentUser = { isAdmin: false, adminPermissions: ['status:manage', 'settings:manage'] };
    renderTab();

    await screen.findByTestId('status-component-row-chat');
    expect(getMock).not.toHaveBeenCalledWith(`${BASE}/database`);
    fireEvent.click(screen.getByTestId('status-tab-view-database'));

    expect(await screen.findByTestId('status-database-hosting')).toHaveTextContent('MongoDB Cloud');
    expect(screen.getByTestId('status-database-check-tls')).toHaveTextContent('Pass');
    expect(screen.getByTestId('status-database-member-role-a.example.mongodb.net:27017')).toHaveTextContent('Primary');
    expect(screen.getByTestId('status-database-size-error')).toHaveTextContent('could not be read');
    expect(screen.getByTestId('status-database-driver-version')).toHaveTextContent('6.20.0');
    const pingTile = screen.getAllByTestId('admin-stat-tile').find(t => t.textContent?.startsWith('Ping latency'));
    expect(pingTile).toHaveTextContent('2.1 ms');
    expect(screen.queryByTestId('status-incidents-card')).not.toBeInTheDocument();
  });

  it('shows a dash, not 0, in a key number whose section did not load', async () => {
    const failed = { items: [], error: 'could not be read' };
    const others = getMock.getMockImplementation()!;
    getMock.mockImplementation(async (url: string) =>
      url === `${BASE}/ops-signals`
        ? {
            data: {
              ...opsSignals,
              queues: { items: [], notConfigured: true },
              alarms: { ...failed, total: null },
              breakers: failed,
              crons: failed,
            },
          }
        : others(url)
    );
    renderTab();
    fireEvent.click(await screen.findByTestId('status-tab-view-ops'));

    await screen.findByTestId('status-ops-alarms-error');
    for (const label of ['Dead letters', 'Alarms firing', 'Breakers not closed', 'Scheduled jobs behind']) {
      const tile = screen.getAllByTestId('admin-stat-tile').find(t => t.textContent?.startsWith(label));
      expect(within(tile!).getByLabelText('None')).toBeInTheDocument();
    }
  });

  it('shows the error state when incidents fail to load', async () => {
    mockGets(() => {
      throw new Error('boom');
    });
    getMock.mockImplementation(async (url: string) => {
      if (url === `${BASE}/incidents`) throw new Error('boom');
      if (url === `${BASE}/overview`) return { data: { ...overview, tickMode } };
      return { data: { components: [] } };
    });
    renderTab();

    expect(await screen.findByText("Couldn't load incidents.")).toBeInTheDocument();
  });

  it('words the empty incident list for each filter', async () => {
    mockGets(() => []);
    renderTab();

    const card = () => within(screen.getByTestId('status-incidents-card'));
    expect(await card().findByText('No active incidents')).toBeInTheDocument();

    const expected = [
      ['draft', 'No draft incidents'],
      ['scheduled', 'No scheduled incidents'],
      ['resolved', 'No resolved incidents'],
      ['retracted', 'No retracted incidents'],
      ['all', 'No incidents yet'],
    ] as const;
    for (const [id, title] of expected) {
      fireEvent.click(screen.getByTestId(`status-incident-views-${id}-btn`));
      expect(await card().findByText(title)).toBeInTheDocument();
    }
  });
});
