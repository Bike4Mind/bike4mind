import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StatusPage } from './StatusPage';
import { StatusErrorBoundary } from './components/ErrorBoundary';
import type { StatusDataSource } from './dataSource';

const merge = vi.hoisted(() => ({ fail: false }));
vi.mock('@bike4mind/common/status', async importOriginal => {
  const actual = await importOriginal<typeof import('@bike4mind/common/status')>();
  return {
    ...actual,
    mergeStatusSources: (...args: Parameters<typeof actual.mergeStatusSources>) => {
      if (merge.fail) throw new Error('merge failed');
      return actual.mergeStatusSources(...args);
    },
  };
});
import { boundaryElement } from './__fixtures__/boundary';
import {
  NOW,
  component,
  minutesAgo,
  detail,
  fakeSource,
  head,
  incidentsIndex,
  indexRow,
  okDays,
  summary,
  uptimeFile,
} from './__fixtures__/data';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  merge.fail = false;
  vi.useRealTimers();
});

const files = (extra: Record<string, unknown> = {}) => ({
  'summary.json': summary({ activeIncidents: [head()] }),
  'incidents.json': incidentsIndex([
    indexRow({ id: 'p3v9q2m7xa', title: 'Earlier outage', startedAt: '2026-11-01T10:00:00Z' }),
  ]),
  'uptime.json': uptimeFile(okDays()),
  ...extra,
});

describe('incident page', () => {
  it('shows the timeline newest first with local and UTC times and the permalink', async () => {
    const fake = fakeSource(files({ 'incidents/k3v9q2m7xa.json': detail() }));
    render(
      <StatusPage
        dataSource={fake.source}
        route={{ name: 'incident', id: 'k3v9q2m7xa' }}
        permalinkBase="https://app.example.com/status"
      />
    );
    expect(await screen.findByRole('heading', { name: 'Chat responses are slow' })).toBeInTheDocument();
    const items = screen.getAllByRole('listitem').filter(li => li.closest('.su-timeline'));
    expect(items.map(li => li.querySelector('strong')?.textContent)).toEqual(['Resolved', 'Identified']);
    expect(items[1].textContent).toContain('(edited)');
    expect(items[0].textContent).toMatch(/\(\d\d:\d\d UTC\)|UTC/);
    expect(
      screen.getByRole('link', { name: 'https://app.example.com/status/incidents/k3v9q2m7xa' })
    ).toBeInTheDocument();
    expect(fake.calls).toContain('incidents/k3v9q2m7xa.json');
  });

  it('shows a real not-found state for a retracted or unknown id', async () => {
    const fake = fakeSource(files());
    render(
      <StatusPage
        dataSource={fake.source}
        route={{ name: 'incident', id: 'zzzzzzzzzz' }}
        permalinkBase="https://app.example.com/status"
      />
    );
    expect(await screen.findByRole('heading', { name: 'Incident not found' })).toBeInTheDocument();
  });

  it('does not request a file for an id that is not a valid incident id', async () => {
    const fake = fakeSource(files());
    render(
      <StatusPage
        dataSource={fake.source}
        route={{ name: 'incident', id: '../summary' }}
        permalinkBase="https://app.example.com/status"
      />
    );
    expect(await screen.findByRole('heading', { name: 'Incident not found' })).toBeInTheDocument();
    expect(fake.calls.some(path => path.startsWith('incidents/'))).toBe(false);
  });

  it('says the data is unavailable on a network failure, not not-found', async () => {
    const fake = fakeSource(files({ 'incidents/k3v9q2m7xa.json': null }));
    render(
      <StatusPage
        dataSource={fake.source}
        route={{ name: 'incident', id: 'k3v9q2m7xa' }}
        permalinkBase="https://app.example.com/status"
      />
    );
    expect(await screen.findByRole('heading', { name: 'Incident data unavailable' })).toBeInTheDocument();
  });
});

describe('history page', () => {
  it('lists the 90-day index and loads an older year on demand', async () => {
    const fake = fakeSource(
      files({
        'archive/2025.json': {
          schemaVersion: 1,
          year: 2025,
          incidents: [indexRow({ id: 'q3v9q2m7xa', title: 'Last year outage', startedAt: '2025-03-01T10:00:00Z' })],
        },
      })
    );
    render(
      <StatusPage dataSource={fake.source} route={{ name: 'history' }} permalinkBase="https://app.example.com/status" />
    );
    expect(await screen.findByRole('heading', { name: 'Incidents in the last 90 days' })).toBeInTheDocument();
    expect(screen.getByText('Earlier outage')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '2025' }));
    expect(await screen.findByText('Last year outage')).toBeInTheDocument();
    expect(fake.calls).toContain('archive/2025.json');
  });

  it('says an archive year has no incidents when its file is missing', async () => {
    const fake = fakeSource(files());
    render(
      <StatusPage dataSource={fake.source} route={{ name: 'history' }} permalinkBase="https://app.example.com/status" />
    );
    await screen.findByRole('heading', { name: 'Older incidents' });
    fireEvent.click(screen.getByRole('button', { name: '2024' }));
    await waitFor(() => expect(screen.getAllByText('No incidents recorded.').length).toBeGreaterThan(0));
  });
});

describe('not found and navigation', () => {
  it('renders the in-app not-found state', async () => {
    const fake = fakeSource(files());
    render(
      <StatusPage
        dataSource={fake.source}
        route={{ name: 'not-found' }}
        permalinkBase="https://app.example.com/status"
      />
    );
    expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeInTheDocument();
  });

  it('uses the navigation hooks for links and intercepts plain clicks only', async () => {
    const fake = fakeSource(files());
    const onNavigate = vi.fn();
    render(
      <StatusPage
        dataSource={fake.source}
        navigation={{
          hrefFor: route =>
            `/status${route.name === 'history' ? '/history' : route.name === 'incident' ? `/incidents/${route.id}` : ''}`,
          onNavigate,
        }}
        permalinkBase="https://app.example.com/status"
      />
    );
    const link = await screen.findByRole('link', { name: 'Chat responses are slow' });
    expect(link).toHaveAttribute('href', '/status/incidents/k3v9q2m7xa');
    fireEvent.click(link, { metaKey: true });
    expect(onNavigate).not.toHaveBeenCalled();
    fireEvent.click(link);
    expect(onNavigate).toHaveBeenCalledWith({ name: 'incident', id: 'k3v9q2m7xa' });
  });
});

describe('error boundary', () => {
  it('lists the raw summary as plain text, with its time, when rendering throws', async () => {
    const { container } = render(await boundaryElement(1));
    expect(container.textContent).toContain('The status page could not be displayed.');
    expect(container.textContent).toContain('(19:39 UTC)');
    expect(screen.getByText('Chat and AI responses: Partial outage')).toBeInTheDocument();
    expect(screen.getByText('File uploads: Operational')).toBeInTheDocument();
    expect(screen.getByText('Chat responses are slow')).toBeInTheDocument();
  });

  it('never words a future-dated raw summary as operational', async () => {
    render(await boundaryElement(-5));
    expect(screen.queryByText('File uploads: Operational')).not.toBeInTheDocument();
    expect(screen.getByText('File uploads: Not confirmed (data out of date)')).toBeInTheDocument();
  });

  it('never words stale data as operational', async () => {
    const { container } = render(await boundaryElement(30));
    expect(container.textContent).toContain('out of date');
    expect(container.textContent).not.toMatch(/Operational/);
    expect(screen.getByText('File uploads: Not confirmed (data out of date)')).toBeInTheDocument();
    expect(screen.getByText('Chat and AI responses: Partial outage')).toBeInTheDocument();
  });

  it('catches a throw while the data is merged, not only while it renders', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const fake = fakeSource({ 'summary.json': summary() });
    merge.fail = true;
    const { container } = render(
      <StatusPage dataSource={fake.source} permalinkBase="https://app.example.com/status" />
    );
    await screen.findByText('The status page could not be displayed. The current data is listed below.');
    // The fallback holds the store, so it goes on to list the data the failed page could not show.
    expect(await screen.findByText(/Chat and AI responses:/)).toBeInTheDocument();
    expect(container.textContent).not.toContain('Status data unavailable');
  });
});

describe('error boundary fallback over time', () => {
  function Boom(): never {
    throw new Error('render failed');
  }

  /** Serves the current summary with no server clock, so staleness follows the (fake) system clock. */
  function liveSource() {
    const state = { probesAsOf: minutesAgo(1), polls: 0 };
    const source: StatusDataSource = {
      hosted: false,
      fileUrl: path => path,
      fetchFile: async path => {
        if (path !== 'summary.json') return { status: 404, body: '', serverNow: null };
        state.polls += 1;
        const body = summary({
          probesAsOf: state.probesAsOf,
          components: [component({ state: 'operational', baseState: 'operational' })],
        });
        return { status: 200, body: JSON.stringify(body), serverNow: null };
      },
    };
    return { source, state };
  }

  const flush = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('turns fresh operational rows to "not confirmed" as time passes with no new data, then follows new data', async () => {
    const { source, state } = liveSource();
    const { container } = render(
      <StatusErrorBoundary source={source}>
        <Boom />
      </StatusErrorBoundary>
    );
    await flush(0);
    expect(container.textContent).toContain('Chat and AI responses: Operational');
    expect(container.textContent).not.toContain('Not confirmed');

    // The same old probe time keeps coming back from the server.
    await flush(10 * 60_000);
    expect(container.textContent).toContain('Chat and AI responses: Not confirmed (data out of date)');
    expect(container.textContent).not.toMatch(/Operational/);

    state.probesAsOf = new Date(Date.now()).toISOString().replace(/\.\d+Z$/, 'Z');
    await flush(31_000);
    expect(container.textContent).toContain('Chat and AI responses: Operational');
    expect(container.textContent).toContain(`(${state.probesAsOf.slice(11, 16)} UTC)`);
  });

  it('releases the store when the fallback unmounts', async () => {
    const { source, state } = liveSource();
    const { unmount } = render(
      <StatusErrorBoundary source={source}>
        <Boom />
      </StatusErrorBoundary>
    );
    await flush(0);
    await flush(61_000);
    expect(state.polls).toBeGreaterThan(1);
    unmount();
    const polls = state.polls;
    await flush(10 * 60_000);
    expect(state.polls).toBe(polls);
  });
});
