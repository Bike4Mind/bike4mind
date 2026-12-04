import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { AxiosError, type InternalAxiosRequestConfig } from 'axios';
import { getThemeConfig } from '@client/app/utils/themes';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() } }));

const mocks = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn() }));
vi.mock('@client/app/contexts/ApiContext', () => ({
  api: {
    get: (...args: unknown[]) => mocks.get(...args),
    post: (...args: unknown[]) => mocks.post(...args),
    patch: (...args: unknown[]) => mocks.patch(...args),
    delete: vi.fn(),
  },
}));

import { toast } from 'sonner';
import { useUser } from '@client/app/contexts/UserContext';
import type { StatusIncidentDetail, StatusIncidentRow } from '@client/app/hooks/data/adminStatusPage';
import { IncidentPanel } from './IncidentPanel';

type CurrentUser = ReturnType<typeof useUser.getState>['currentUser'];
const signIn = (user: { isAdmin: boolean; adminPermissions?: string[] }) =>
  useUser.setState({ currentUser: user as unknown as CurrentUser });

const theme = extendTheme({ ...getThemeConfig() });
const NOW = '2026-12-01T12:00:00.000Z';

const incident = (overrides: Partial<StatusIncidentRow> = {}): StatusIncidentRow => ({
  publicId: 'abcde12345',
  kind: 'incident',
  published: true,
  source: 'admin',
  classification: 'standard',
  title: 'Sentinel incident title',
  status: 'investigating',
  impact: 'minor',
  components: [],
  startedAt: NOW,
  updatedAt: NOW,
  version: 7,
  updates: [{ updateId: 'u_1', at: NOW, status: 'investigating', body: 'Sentinel first update', authorId: 'a' }],
  internalNotes: [{ at: NOW, authorId: 'a', body: 'Sentinel internal note' }],
  ...overrides,
});

const httpError = (status: number, data: Record<string, unknown>) =>
  new AxiosError('failed', 'ERR_BAD_REQUEST', {} as InternalAxiosRequestConfig, null, {
    status,
    statusText: '',
    headers: {},
    config: {} as InternalAxiosRequestConfig,
    data,
  });

let rerenderPanel: (value: StatusIncidentRow, nextComponents?: StatusIncidentDetail['components']) => void = () =>
  undefined;

const renderPanel = (
  value: StatusIncidentRow,
  onStale = vi.fn(),
  components: StatusIncidentDetail['components'] = []
) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = (current: StatusIncidentRow, currentComponents = components) => (
    <QueryClientProvider client={client}>
      <CssVarsProvider theme={theme}>
        <IncidentPanel incident={current} components={currentComponents} onStale={onStale} />
      </CssVarsProvider>
    </QueryClientProvider>
  );
  const view = render(tree(value));
  rerenderPanel = (next, nextComponents) => view.rerender(tree(next, nextComponents));
  return onStale;
};

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

const write = (text: string) =>
  fireEvent.change(screen.getByTestId('status-compose-body-input'), { target: { value: text } });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.get.mockImplementation((url: string) =>
    Promise.resolve({
      data:
        url === '/api/admin/status-page/components'
          ? {
              components: [
                { key: 'k1', publicSlug: 'alpha-service', name: 'Alpha service' },
                { key: 'k2', publicSlug: 'beta-service', name: 'Beta service' },
              ],
            }
          : { server: {} },
    })
  );
  mocks.post.mockResolvedValue({ data: { published: true, incident: incident() } });
  mocks.patch.mockResolvedValue({ data: { published: true, incident: incident() } });
});

describe('IncidentPanel', () => {
  it('shows the timeline and the internal notes to a manager', () => {
    signIn({ isAdmin: false, adminPermissions: ['status:manage'] });
    renderPanel(incident());

    expect(screen.getByTestId('status-update-u_1')).toHaveTextContent('Sentinel first update');
    expect(screen.getByTestId('status-incident-notes')).toHaveTextContent('Sentinel internal note');
  });

  it('shows the timeline only to a reader without status:manage', () => {
    signIn({ isAdmin: false, adminPermissions: ['support:read'] });
    renderPanel(incident());

    expect(screen.getByTestId('status-update-u_1')).toBeInTheDocument();
    expect(screen.queryByTestId('status-incident-compose')).not.toBeInTheDocument();
    expect(screen.queryByTestId('status-incident-notes')).not.toBeInTheDocument();
    expect(screen.queryByTestId('status-incident-retract-btn')).not.toBeInTheDocument();
  });

  it('posts an update pinned to the loaded version', async () => {
    signIn({ isAdmin: false, adminPermissions: ['status:manage'] });
    renderPanel(incident());
    write('We have a fix in place.');

    fireEvent.click(screen.getByTestId('status-compose-submit'));

    await waitFor(() =>
      expect(mocks.post).toHaveBeenCalledWith('/api/admin/status-page/incidents/abcde12345/updates', {
        version: 7,
        status: 'investigating',
        body: 'We have a fix in place.',
        acknowledgedWarnings: [],
      })
    );
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Saved'));
  });

  it('keeps the current status on an update unless another one is picked', async () => {
    signIn({ isAdmin: false, adminPermissions: ['status:manage'] });
    renderPanel(incident({ status: 'identified' }));
    write('Still working on the cause.');

    fireEvent.click(screen.getByTestId('status-compose-submit'));

    await waitFor(() =>
      expect(mocks.post).toHaveBeenCalledWith(
        '/api/admin/status-page/incidents/abcde12345/updates',
        expect.objectContaining({ status: 'identified' })
      )
    );
  });

  it('adds an internal note without a version', async () => {
    signIn({ isAdmin: false, adminPermissions: ['status:manage'] });
    renderPanel(incident());
    fireEvent.click(screen.getByTestId('status-compose-tabs-note-btn'));
    fireEvent.change(screen.getByTestId('status-note-input'), { target: { value: 'Call the vendor.' } });

    fireEvent.click(screen.getByTestId('status-compose-submit'));

    await waitFor(() =>
      expect(mocks.post).toHaveBeenCalledWith('/api/admin/status-page/incidents/abcde12345/notes', {
        body: 'Call the vendor.',
      })
    );
  });

  it('reloads and asks for a retry when the incident changed under the editor', async () => {
    signIn({ isAdmin: false, adminPermissions: ['status:manage'] });
    mocks.post.mockRejectedValue(httpError(409, { error: 'The incident changed since it was loaded' }));
    const onStale = renderPanel(incident());
    write('We have a fix in place.');

    fireEvent.click(screen.getByTestId('status-compose-submit'));

    await waitFor(() => expect(onStale).toHaveBeenCalled());
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('changed since you opened it'));
  });

  it('turns a server-side text warning into an acknowledgement and resends it with the code', async () => {
    signIn({ isAdmin: false, adminPermissions: ['status:manage'] });
    mocks.post.mockRejectedValueOnce(
      httpError(400, {
        error: 'Acknowledge the text warnings to continue',
        code: 'status_text_warnings',
        field: 'updateBody',
        warnings: [{ code: 'link_plain_text', message: 'A link will render as plain text' }],
      })
    );
    renderPanel(incident());
    write('Details at https://example.invalid/status');

    fireEvent.click(screen.getByTestId('status-compose-submit'));
    const box = await screen.findByTestId('status-compose-body-warning-link_plain_text');
    expect(screen.getByTestId('status-compose-submit')).toBeDisabled();

    fireEvent.click(box);
    fireEvent.click(screen.getByTestId('status-compose-submit'));

    await waitFor(() =>
      expect(mocks.post).toHaveBeenLastCalledWith(
        '/api/admin/status-page/incidents/abcde12345/updates',
        expect.objectContaining({ acknowledgedWarnings: ['link_plain_text'] })
      )
    );
  });

  it('keeps retract disabled with a reason for a manager who is not a full admin', () => {
    signIn({ isAdmin: false, adminPermissions: ['status:manage'] });
    renderPanel(incident());

    expect(screen.getByTestId('status-incident-retract-btn')).toBeDisabled();
    expect(screen.getByText('Only full administrators can do this')).toBeInTheDocument();
  });

  it('lets a full admin retract with a reason', async () => {
    signIn({ isAdmin: true });
    renderPanel(incident());

    fireEvent.click(screen.getByTestId('status-incident-retract-btn'));
    fireEvent.click(await screen.findByTestId('status-retract-dialog-reason-input-preset-0'));
    fireEvent.click(screen.getByTestId('status-retract-dialog-confirm-btn'));

    await waitFor(() =>
      expect(mocks.post).toHaveBeenCalledWith('/api/admin/status-page/incidents/abcde12345/retract', {
        version: 7,
        reason: 'Declared in error',
      })
    );
  });

  it('blocks every public write on a security-classified incident for a non-full admin', () => {
    signIn({ isAdmin: false, adminPermissions: ['status:manage'] });
    renderPanel(incident({ classification: 'security' }));
    write('We have a fix in place.');

    expect(screen.getByTestId('status-compose-submit')).toBeDisabled();
    expect(screen.getByTestId('status-compose-hint')).toHaveTextContent('security-classified');
  });

  it('offers Reopen, not Post update, on a resolved incident', () => {
    signIn({ isAdmin: false, adminPermissions: ['status:manage'] });
    renderPanel(incident({ status: 'resolved', resolvedAt: minutesAgo(30) }));

    expect(screen.getByTestId('status-compose-tabs-reopen-btn')).toBeInTheDocument();
    expect(screen.queryByTestId('status-compose-tabs-update-btn')).not.toBeInTheDocument();
  });

  it('keeps the typed text when a new version of the incident arrives', () => {
    signIn({ isAdmin: false, adminPermissions: ['status:manage'] });
    renderPanel(incident());
    write('Half written update');

    rerenderPanel(incident({ version: 8 }));

    expect(screen.getByTestId('status-compose-body-input')).toHaveValue('Half written update');
  });
});

describe('actions the server would refuse', () => {
  beforeEach(() => signIn({ isAdmin: false, adminPermissions: ['status:manage'] }));

  it('offers a postmortem only once the incident is resolved, and says why not before', () => {
    renderPanel(incident());

    expect(screen.queryByTestId('status-compose-tabs-postmortem-btn')).not.toBeInTheDocument();
    expect(screen.getByTestId('status-compose-unavailable')).toHaveTextContent('once the incident is resolved');
  });

  it('offers a postmortem on a resolved incident', () => {
    renderPanel(incident({ status: 'resolved', resolvedAt: minutesAgo(30) }));

    expect(screen.getByTestId('status-compose-tabs-postmortem-btn')).toBeInTheDocument();
  });

  it('drops Reopen after the 24 hour window and explains it', () => {
    renderPanel(incident({ status: 'resolved', resolvedAt: minutesAgo(25 * 60) }));

    expect(screen.queryByTestId('status-compose-tabs-reopen-btn')).not.toBeInTheDocument();
    expect(screen.getByTestId('status-compose-unavailable')).toHaveTextContent('24 hours');
  });

  it('never offers Reopen on a maintenance', () => {
    renderPanel(incident({ kind: 'maintenance', status: 'completed', resolvedAt: minutesAgo(30) }));

    expect(screen.queryByTestId('status-compose-tabs-reopen-btn')).not.toBeInTheDocument();
  });

  it('has no impact or component control in a maintenance update, and can extend the end', async () => {
    renderPanel(
      incident({
        kind: 'maintenance',
        status: 'scheduled',
        impact: 'none',
        scheduledStartAt: '2026-12-02T10:00:00.000Z',
        scheduledEndAt: '2026-12-02T11:00:00.000Z',
      })
    );

    expect(screen.queryByTestId('status-update-impact')).not.toBeInTheDocument();
    expect(screen.queryByTestId('status-incident-components')).not.toBeInTheDocument();
    write('The window is longer than planned.');
    fireEvent.change(screen.getByTestId('status-update-extend-end'), { target: { value: '2026-12-04T12:30' } });
    fireEvent.click(screen.getByTestId('status-compose-submit'));

    await waitFor(() =>
      expect(mocks.post).toHaveBeenCalledWith(
        '/api/admin/status-page/incidents/abcde12345/updates',
        expect.objectContaining({
          status: 'scheduled',
          scheduledEndAt: new Date('2026-12-04T12:30').toISOString(),
        })
      )
    );
    const sent = mocks.post.mock.calls[0][1] as Record<string, unknown>;
    expect(sent).not.toHaveProperty('impact');
    expect(sent).not.toHaveProperty('components');
  });

  it('blocks an extension that does not move the end later', () => {
    renderPanel(
      incident({
        kind: 'maintenance',
        status: 'scheduled',
        scheduledEndAt: '2026-12-02T11:00:00.000Z',
      })
    );
    write('Shorter, not longer.');
    fireEvent.change(screen.getByTestId('status-update-extend-end'), { target: { value: '2026-12-02T08:00' } });

    expect(screen.getByTestId('status-compose-submit')).toBeDisabled();
    expect(screen.getByTestId('status-compose-hint')).toHaveTextContent('later than the current end');
  });
});

describe('update extras and corrections', () => {
  beforeEach(() => signIn({ isAdmin: false, adminPermissions: ['status:manage'] }));

  it('sends affected components only after they are edited', async () => {
    renderPanel(incident(), vi.fn(), [{ componentKey: 'k', impact: 'degraded', slug: 'alpha-service' }]);
    write('Now also partial.');
    fireEvent.click(screen.getByTestId('status-compose-submit'));
    await waitFor(() => expect(mocks.post).toHaveBeenCalled());
    expect(mocks.post.mock.calls[0][1]).not.toHaveProperty('components');
  });

  it('corrects the latest update inside the window', async () => {
    renderPanel(
      incident({
        updates: [{ updateId: 'u_1', at: minutesAgo(2), status: 'investigating', body: 'Typo here', authorId: 'a' }],
      })
    );

    fireEvent.click(screen.getByTestId('status-update-correct-btn'));
    fireEvent.change(screen.getByTestId('status-correct-body-input'), { target: { value: 'Fixed text' } });
    fireEvent.click(screen.getByTestId('status-correct-submit'));

    await waitFor(() =>
      expect(mocks.patch).toHaveBeenCalledWith('/api/admin/status-page/incidents/abcde12345/updates', {
        version: 7,
        updateId: 'u_1',
        body: 'Fixed text',
        acknowledgedWarnings: [],
      })
    );
  });

  it('offers no correction once the window has passed', () => {
    renderPanel(
      incident({
        updates: [{ updateId: 'u_1', at: minutesAgo(40), status: 'investigating', body: 'Old', authorId: 'a' }],
      })
    );

    expect(screen.queryByTestId('status-update-correct-btn')).not.toBeInTheDocument();
  });

  it('shows the time to first public update from detection', () => {
    renderPanel(incident({ detectedAt: '2026-12-01T11:40:00.000Z', firstPublishedAt: '2026-12-01T11:55:00.000Z' }));

    expect(screen.getByTestId('admin-stat-strip')).toHaveTextContent('Time to first public update15 min');
  });

  it('shows the postmortem due date', () => {
    renderPanel(
      incident({ status: 'resolved', resolvedAt: minutesAgo(5), postmortemDueAt: '2026-12-08T09:00:00.000Z' })
    );

    expect(screen.getByTestId('admin-stat-strip')).toHaveTextContent('Postmortem due');
  });
});

describe('classification', () => {
  it('lets a status manager raise a published incident to security', async () => {
    signIn({ isAdmin: false, adminPermissions: ['status:manage'] });
    renderPanel(incident());

    fireEvent.click(screen.getByTestId('status-incident-classification-btn'));
    expect(mocks.patch).not.toHaveBeenCalled();
    expect(await screen.findByTestId('status-classification-dialog')).toHaveTextContent('only a full administrator');
    fireEvent.click(screen.getByTestId('status-classification-dialog-confirm-btn'));

    await waitFor(() =>
      expect(mocks.patch).toHaveBeenCalledWith('/api/admin/status-page/incidents/abcde12345', {
        version: 7,
        classification: 'security',
      })
    );
  });

  it('disables lowering for a manager who is not a full admin', async () => {
    signIn({ isAdmin: false, adminPermissions: ['status:manage'] });
    renderPanel(incident({ classification: 'security' }));
    expect(screen.getByTestId('status-incident-classification-btn')).toBeDisabled();
  });

  it('lets a full admin lower it', async () => {
    signIn({ isAdmin: true });
    renderPanel(incident({ classification: 'security' }));

    fireEvent.click(screen.getByTestId('status-incident-classification-btn'));

    await waitFor(() =>
      expect(mocks.patch).toHaveBeenCalledWith('/api/admin/status-page/incidents/abcde12345', {
        version: 7,
        classification: 'standard',
      })
    );
  });
});

describe('review fixes', () => {
  beforeEach(() => signIn({ isAdmin: false, adminPermissions: ['status:manage'] }));
  afterEach(() => vi.useRealTimers());

  it('follows the components of a refetched incident until the admin edits them', async () => {
    const alpha = { componentKey: 'k1', impact: 'degraded' as const, slug: 'alpha-service' };
    const beta = { componentKey: 'k2', impact: 'major_outage' as const, slug: 'beta-service' };
    renderPanel(incident(), vi.fn(), [alpha]);
    await waitFor(() => expect(screen.getByTestId('status-affected-alpha-service')).toBeChecked());

    rerenderPanel(incident({ version: 8 }), [alpha, beta]);
    await waitFor(() => expect(screen.getByTestId('status-affected-beta-service')).toBeChecked());
    fireEvent.click(screen.getByTestId('status-affected-alpha-service'));
    write('Only beta now.');
    fireEvent.click(screen.getByTestId('status-compose-submit'));

    await waitFor(() =>
      expect(mocks.post).toHaveBeenCalledWith(
        '/api/admin/status-page/incidents/abcde12345/updates',
        expect.objectContaining({ components: [{ slug: 'beta-service', impact: 'major_outage' }] })
      )
    );
  });

  it('says the impact is worked out from the components once they are edited', async () => {
    renderPanel(incident());
    expect(screen.getByText('Keep minor')).toBeInTheDocument();

    fireEvent.click(await screen.findByTestId('status-affected-alpha-service'));

    expect(screen.getByText('Worked out from the components')).toBeInTheDocument();
  });

  it('hides the time to first public update for a maintenance', () => {
    renderPanel(
      incident({
        kind: 'maintenance',
        status: 'scheduled',
        firstPublishedAt: NOW,
        startedAt: '2026-12-09T10:00:00.000Z',
      })
    );

    expect(screen.queryByText('Time to first public update')).not.toBeInTheDocument();
  });

  it('never renders NaN for a bad date', () => {
    renderPanel(incident({ firstPublishedAt: 'not a date' }));

    expect(screen.getByTestId('admin-stat-strip')).not.toHaveTextContent('NaN');
    expect(screen.getByTestId('admin-stat-strip')).toHaveTextContent('Time to first public update-');
  });

  it('closes the correction window while the panel stays open', () => {
    vi.useFakeTimers();
    renderPanel(
      incident({
        updates: [{ updateId: 'u_1', at: minutesAgo(1), status: 'investigating', body: 'Fresh', authorId: 'a' }],
      })
    );
    expect(screen.getByTestId('status-update-correct-btn')).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(16 * 60_000);
    });

    expect(screen.queryByTestId('status-update-correct-btn')).not.toBeInTheDocument();
  });

  it('treats a correction that only changes invisible characters as unchanged', () => {
    renderPanel(
      incident({
        updates: [{ updateId: 'u_1', at: minutesAgo(1), status: 'investigating', body: 'Typohere', authorId: 'a' }],
      })
    );

    fireEvent.click(screen.getByTestId('status-update-correct-btn'));
    fireEvent.change(screen.getByTestId('status-correct-body-input'), { target: { value: 'Typo\u200bhere' } });

    expect(screen.getByTestId('status-correct-submit')).toBeDisabled();
    expect(screen.getByTestId('status-correct-hint')).toHaveTextContent('Change the text first');
  });
});
