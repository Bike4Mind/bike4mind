import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DisplayState, PublicBreakglassEntry } from '@bike4mind/common/status';
import { AUTOMATED_SENTENCE, NOT_MONITORED_TEXT } from './components/ComponentList';
import { StatusPage } from './StatusPage';
import {
  NOW,
  breakglass,
  component,
  external,
  fakeSource,
  head,
  indexRow,
  incidentsIndex,
  minutesAgo,
  minutesFromNow,
  okDays,
  summary,
  uptimeFile,
  type FakeFiles,
} from './__fixtures__/data';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const page = async (files: FakeFiles, options: { hosted?: boolean } = {}) => {
  const fake = fakeSource(files, options);
  const view = render(<StatusPage dataSource={fake.source} permalinkBase="https://app.example.com/status" />);
  await screen.findByRole('status');
  return { ...view, ...fake };
};

const base = (extra: Partial<ReturnType<typeof summary>> = {}): FakeFiles => ({
  'summary.json': summary(extra),
  'incidents.json': incidentsIndex(),
  'uptime.json': uptimeFile(okDays()),
});

const headline = () => screen.getByRole('status').textContent;

describe('headline and states', () => {
  it('shows all systems operational with the component list', async () => {
    await page(base());
    expect(headline()).toContain('All systems operational');
    expect(screen.getByRole('heading', { name: 'Platform' })).toBeInTheDocument();
    expect(screen.getByText('Chat and AI responses')).toBeInTheDocument();
  });

  it.each<[DisplayState, string]>([
    ['degraded', 'Degraded performance'],
    ['partial_outage', 'Partial outage'],
    ['major_outage', 'Major outage'],
    ['unknown', 'Unknown'],
  ])('shows the %s state as icon and text', async (state, label) => {
    const { container } = await page(
      base({ overall: { state, notice: null }, components: [component({ state, baseState: state })] })
    );
    const row = container.querySelector('.su-row');
    expect(within(row as HTMLElement).getByText(label)).toBeInTheDocument();
    expect(row?.querySelector('.su-pill svg')).not.toBeNull();
  });

  it('shows the offline notice as a fixed sentence', async () => {
    await page(base({ overall: { state: 'operational', notice: 'offline' } }));
    expect(screen.getByText('The service is currently offline.')).toBeInTheDocument();
  });
});

describe('freshness', () => {
  it('shows a delayed view, never green, when the probes are older than the stale threshold', async () => {
    await page(base({ probesAsOf: minutesAgo(10) }));
    expect(headline()).toMatch(/^Live status delayed, last confirmed /);
    expect(headline()).not.toContain('operational');
    expect(screen.getByText(/Last known state, as of /)).toBeInTheDocument();
  });

  it('shows probed rows as unknown and says so when hard-stale', async () => {
    const { container } = await page(base({ probesAsOf: minutesAgo(20) }));
    expect(headline()).toContain('Live status delayed');
    expect(within(container.querySelector('.su-row') as HTMLElement).getByText('Unknown')).toBeInTheDocument();
    expect(screen.getByText(/have not reported for over 15 minutes/)).toBeInTheDocument();
  });

  it.each([
    ['a 503', { status: 503, body: '{"error":"unavailable"}' }],
    ['a 404', undefined],
    ['HTML', { status: 200, body: '<html></html>' }],
    ['a schema failure', { status: 200, body: '{"schemaVersion":1}' }],
    ['a network failure', null],
  ])('shows the unavailable view for %s, with no green and no blank page', async (_name, summaryEntry) => {
    const { container } = await page({ ...base(), 'summary.json': summaryEntry });
    expect(headline()).toBe('Status data unavailable');
    expect(container.querySelector('.su-row')).toBeNull();
    expect(container.querySelector('.su-pill[data-state="operational"]')).toBeNull();
  });

  it('shows break-glass incidents while the summary is unavailable', async () => {
    const entry: PublicBreakglassEntry = {
      ...head({ title: 'Edge outage', updatedAt: minutesAgo(1), components: [] }),
      latestUpdates: [
        {
          id: 'u_bg',
          at: minutesAgo(1),
          status: 'investigating',
          body: 'Looking into it.',
          edited: false,
          truncated: false,
        },
      ],
      writtenSeq: 1,
      journalNonce: 'abcdefghijklmnop',
    };
    await page(
      { ...base(), 'summary.json': { status: 503 }, 'breakglass.json': breakglass([entry], { seq: 1 }) },
      { hosted: true }
    );
    expect(headline()).toBe('Status data unavailable');
    expect(screen.getByText('Edge outage')).toBeInTheDocument();
  });
});

describe('rows', () => {
  it('shows the fixed automated sentence on auto-detected outage rows only', async () => {
    const { unmount } = await page(
      base({
        components: [component({ state: 'partial_outage', baseState: 'partial_outage', autoDetected: true })],
      })
    );
    expect(screen.getByText(AUTOMATED_SENTENCE)).toBeInTheDocument();
    unmount();
    await page(base({ components: [component({ state: 'partial_outage', baseState: 'partial_outage' })] }));
    expect(screen.queryByText(AUTOMATED_SENTENCE)).toBeNull();
  });

  it('marks manual rows as not monitored and gives them no bars', async () => {
    await page({
      ...base({ components: [component({ monitoring: 'manual', externallyMonitored: false })] }),
      'uptime.json': uptimeFile(okDays()),
    });
    expect(screen.getByText(NOT_MONITORED_TEXT)).toBeInTheDocument();
    expect(screen.queryByRole('img')).toBeNull();
  });

  it('keeps the maintenance label beside a red state and the maintenance headline', async () => {
    const maintenance = head({
      id: 'm3v9q2m7xa',
      kind: 'maintenance',
      title: 'Database upgrade',
      status: 'scheduled',
      impact: 'none',
      components: [{ slug: 'chat', impact: 'major_outage' }],
      scheduledStartAt: minutesAgo(5),
      scheduledEndAt: minutesFromNow(30),
      startedAt: minutesAgo(5),
      updatedAt: minutesAgo(5),
    });
    const { container } = await page(
      base({
        overall: { state: 'major_outage', notice: null },
        components: [
          component({
            state: 'major_outage',
            baseState: 'major_outage',
            maintenance: { incidentId: maintenance.id, endsAt: minutesFromNow(30) },
          }),
        ],
        upcomingMaintenance: [maintenance],
      })
    );
    const row = container.querySelector('.su-row') as HTMLElement;
    expect(within(row).getByText('Major outage')).toBeInTheDocument();
    expect(within(row).getByText(/Maintenance in progress until/)).toBeInTheDocument();
    expect(headline()).toContain('Maintenance in progress');
  });

  it('shows the vendor upstream indicator and an allowlisted vendor link', async () => {
    await page(
      base({
        components: [
          component({
            slug: 'openai',
            name: 'OpenAI',
            monitoring: 'vendor',
            externallyMonitored: false,
            state: 'degraded',
            baseState: 'degraded',
            vendor: {
              statusPageUrl: 'https://status.vendor.example.com',
              upstream: { indicator: 'minor', checkedAt: minutesAgo(1) },
            },
          }),
        ],
      })
    );
    expect(screen.getByText(/Reported by vendor: minor issues/)).toBeInTheDocument();
    const link = screen.getByRole('link', { name: /Vendor status page \(status\.vendor\.example\.com\)/ });
    expect(link).toHaveAttribute('href', 'https://status.vendor.example.com/');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer nofollow');
  });

  it('shows child rows under their parent', async () => {
    await page(
      base({
        components: [
          component({
            children: [{ ...component({ slug: 'sso', name: 'Single sign-on' }), group: undefined } as never],
          }),
        ],
      })
    );
    expect(screen.getByText('Single sign-on')).toBeInTheDocument();
  });
});

describe('merged sources', () => {
  it('shows an unreconciled break-glass incident above the applied sequence', async () => {
    const entry: PublicBreakglassEntry = {
      ...head({ id: 'b3v9q2m7xa', title: 'Emergency notice', updatedAt: minutesAgo(2), startedAt: minutesAgo(3) }),
      latestUpdates: [
        { id: 'u_bg', at: minutesAgo(2), status: 'investigating', body: 'Stand by.', edited: false, truncated: false },
      ],
      writtenSeq: 13,
      journalNonce: 'abcdefghijklmnop',
    };
    const { container } = await page(
      { ...base(), 'breakglass.json': breakglass([entry], { updatedAt: minutesAgo(2) }) },
      { hosted: true }
    );
    expect(screen.getByText('Emergency notice')).toBeInTheDocument();
    expect(within(container.querySelector('.su-row') as HTMLElement).getByText('Partial outage')).toBeInTheDocument();
  });

  it('ignores a break-glass entry the summary has already applied', async () => {
    const entry: PublicBreakglassEntry = {
      ...head({ id: 'b3v9q2m7xa', title: 'Old notice' }),
      writtenSeq: 12,
      journalNonce: 'abcdefghijklmnop',
    };
    await page({ ...base(), 'breakglass.json': breakglass([entry]) }, { hosted: true });
    expect(screen.queryByText('Old notice')).toBeNull();
  });

  it('turns a stale summary red when the external check says down', async () => {
    const { container } = await page(
      { ...base({ probesAsOf: minutesAgo(6) }), 'external.json': external({ state: 'down', since: minutesAgo(5) }) },
      { hosted: true }
    );
    expect(headline()).toContain('Live status delayed');
    expect(within(container.querySelector('.su-row') as HTMLElement).getByText('Major outage')).toBeInTheDocument();
    expect(screen.getByText('An independent check cannot reach the service.')).toBeInTheDocument();
  });

  it('does not request break-glass or external files where there is no status site', async () => {
    const { calls } = await page(base());
    expect(calls).not.toContain('breakglass.json');
    expect(calls).not.toContain('external.json');
  });
});

describe('incidents', () => {
  it('lists active incidents with impact, status, latest update and components', async () => {
    await page(
      base({
        overall: { state: 'partial_outage', notice: null },
        components: [component({ state: 'partial_outage', baseState: 'partial_outage' })],
        activeIncidents: [head()],
      })
    );
    const card = screen.getByRole('article');
    expect(within(card).getByRole('link', { name: 'Chat responses are slow' })).toHaveAttribute(
      'href',
      '/incidents/k3v9q2m7xa'
    );
    expect(within(card).getByText('Major impact')).toBeInTheDocument();
    expect(within(card).getByText('Identified')).toBeInTheDocument();
    expect(within(card).getByText('Working on it.')).toBeInTheDocument();
    expect(within(card).getByText('Affected: Chat and AI responses')).toBeInTheDocument();
  });

  it('lists upcoming maintenance', async () => {
    await page(
      base({
        upcomingMaintenance: [
          head({
            id: 'm3v9q2m7xa',
            kind: 'maintenance',
            title: 'Planned work',
            status: 'scheduled',
            impact: 'none',
            scheduledStartAt: minutesFromNow(60),
            scheduledEndAt: minutesFromNow(120),
          }),
        ],
      })
    );
    expect(screen.getByRole('heading', { name: 'Maintenance' })).toBeInTheDocument();
    expect(screen.getByText('Planned work')).toBeInTheDocument();
  });

  it('groups past incidents by UTC day and says when a day had none', async () => {
    const row = indexRow({ id: 'p3v9q2m7xa', title: 'Yesterday glitch', startedAt: '2026-11-22T10:00:00Z' });
    await page({ ...base(), 'incidents.json': incidentsIndex([row]) });
    const day = screen.getByRole('heading', { name: '22 Nov 2026' }).parentElement as HTMLElement;
    expect(within(day).getByText('Yesterday glitch')).toBeInTheDocument();
    const today = screen.getByRole('heading', { name: '23 Nov 2026' }).parentElement as HTMLElement;
    expect(within(today).getByText('No incidents reported.')).toBeInTheDocument();
    expect(screen.getAllByText('No incidents reported.')).toHaveLength(13);
  });

  it('says the history is unavailable instead of claiming no incidents', async () => {
    await page({ ...base(), 'incidents.json': { status: 503 } });
    expect(screen.getByText('Incident history is unavailable right now.')).toBeInTheDocument();
    expect(screen.queryByText('No incidents reported.')).toBeNull();
  });
});

describe('uptime bars', () => {
  const days = (count: number, last: [string, number | null, number, number] = ['o', 10000, 0, 0]) =>
    Array.from({ length: count }, (_, index) =>
      index === count - 1 ? last : (['o', 10000, 0, 0] as [string, number | null, number, number])
    ) as never;

  it('is one image with a summary label and a hidden table of days', async () => {
    const withIncidents = Array.from({ length: 90 }, (_, index) =>
      index === 10 || index === 20 ? ['p', 9800, 30, 1] : ['o', 10000, 0, 0]
    ) as never;
    const { container } = await page({ ...base(), 'uptime.json': uptimeFile(withIncidents) });
    const image = screen.getByRole('img');
    expect(image).toHaveAttribute('aria-label', '90 days, 99.95% uptime, 2 days with incidents');
    expect(image).toHaveAttribute('tabindex', '0');
    expect(container.querySelectorAll('.su-bar[aria-hidden="true"]')).toHaveLength(90);
    const table = container.querySelector('table.su-sr-only') as HTMLElement;
    expect(within(table).getAllByRole('row')).toHaveLength(91);
    expect(within(table).getAllByText('Partial outage', { selector: 'td' })).toHaveLength(2);
  });

  it('shows no-data days as no data in the bars and the table', async () => {
    const { container } = await page({ ...base(), 'uptime.json': uptimeFile(days(90, ['n', null, 0, 0])) });
    expect(container.querySelectorAll('.su-bar[data-code="n"]')).toHaveLength(1);
    expect(
      within(container.querySelector('table') as HTMLElement).getAllByText('No data', { selector: 'td' }).length
    ).toBeGreaterThan(0);
  });

  it('moves a roving focus with the arrow keys and shows the day tooltip', async () => {
    const { container } = await page({ ...base(), 'uptime.json': uptimeFile(days(90, ['m', 9000, 120, 2])) });
    const image = screen.getByRole('img');
    act(() => image.focus());
    expect(container.querySelector('.su-tip')?.textContent).toBe(
      '23 Nov 2026: Major outage, 90.00% uptime, 120 minutes of downtime, 2 incidents'
    );
    fireEvent.keyDown(image, { key: 'ArrowLeft' });
    expect(container.querySelector('.su-tip')?.textContent).toContain('22 Nov 2026: Operational');
    fireEvent.keyDown(image, { key: 'Home' });
    expect(container.querySelector('.su-tip')?.textContent).toContain('26 Aug 2026');
    fireEvent.keyDown(image, { key: 'Escape' });
    expect(container.querySelector('.su-tip')).toBeNull();
  });

  it('describes the focused bar with the active day, and drops the description with the tooltip', async () => {
    await page({ ...base(), 'uptime.json': uptimeFile(days(90, ['m', 9000, 120, 2])) });
    const image = screen.getByRole('img');
    const described = () => {
      const id = image.getAttribute('aria-describedby');
      const tip = id ? document.getElementById(id) : null;
      return { tip, text: tip?.textContent ?? null };
    };
    act(() => image.focus());
    expect(described().tip).not.toHaveAttribute('aria-hidden');
    expect(described().text).toContain('23 Nov 2026: Major outage');
    fireEvent.keyDown(image, { key: 'ArrowLeft' });
    expect(described().text).toContain('22 Nov 2026: Operational');
    fireEvent.keyDown(image, { key: 'Escape' });
    expect(image).not.toHaveAttribute('aria-describedby');
  });

  it('clears the active day when the 30 and 90 day views toggle', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(max-width: 639px)',
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    const { container } = await page({ ...base(), 'uptime.json': uptimeFile(okDays()) });
    act(() => screen.getByRole('img').focus());
    expect(container.querySelector('.su-tip')).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show 90 days' }));
    expect(container.querySelector('.su-tip')).toBeNull();
  });

  it('opens the tooltip on tap', async () => {
    const { container } = await page({ ...base(), 'uptime.json': uptimeFile(days(90)) });
    fireEvent.click(container.querySelectorAll('.su-bar')[5]);
    expect(container.querySelector('.su-tip')).not.toBeNull();
    fireEvent.click(container.querySelectorAll('.su-bar')[5]);
    expect(container.querySelector('.su-tip')).toBeNull();
  });

  it('shows 30 bars at 375 px with a toggle for 90', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(max-width: 639px)',
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    const { container } = await page({ ...base(), 'uptime.json': uptimeFile(okDays()) });
    expect(container.querySelectorAll('.su-bar')).toHaveLength(30);
    fireEvent.click(screen.getByRole('button', { name: 'Show 90 days' }));
    expect(container.querySelectorAll('.su-bar')).toHaveLength(90);
    fireEvent.click(screen.getByRole('button', { name: 'Show 30 days' }));
    expect(container.querySelectorAll('.su-bar')).toHaveLength(30);
  });

  it('shows all 90 bars and no toggle on a wide screen', async () => {
    const { container } = await page({ ...base(), 'uptime.json': uptimeFile(okDays()) });
    expect(container.querySelectorAll('.su-bar')).toHaveLength(90);
    expect(screen.queryByRole('button', { name: /Show/ })).toBeNull();
  });
});

describe('accessibility', () => {
  it('has a polite live region that only holds the headline', async () => {
    await page(base());
    const region = screen.getByRole('status');
    expect(region).toHaveAttribute('aria-live', 'polite');
    expect(region).toHaveAttribute('aria-atomic', 'true');
    expect(region.textContent).toBe('All systems operational');
  });

  it('does not touch the live region when a poll brings the same headline', async () => {
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(NOW);
    const fake = fakeSource(base());
    render(<StatusPage dataSource={fake.source} permalinkBase="https://app.example.com/status" />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    const region = screen.getByRole('status');
    const mutations: MutationRecord[] = [];
    const observer = new MutationObserver(records => mutations.push(...records));
    observer.observe(region, { subtree: true, childList: true, characterData: true, attributes: true });
    fake.set('summary.json', summary({ seq: 48212, generatedAt: minutesAgo(0.5) }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(31_000);
    });
    expect(fake.calls.filter(path => path === 'summary.json').length).toBeGreaterThan(1);
    expect([...mutations, ...observer.takeRecords()]).toEqual([]);
    observer.disconnect();
  });

  it('announces a change of headline', async () => {
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(NOW);
    const fake = fakeSource(base());
    render(<StatusPage dataSource={fake.source} permalinkBase="https://app.example.com/status" />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByRole('status').textContent).toBe('All systems operational');
    fake.set(
      'summary.json',
      summary({
        overall: { state: 'major_outage', notice: null },
        components: [component({ state: 'major_outage', baseState: 'major_outage' })],
      })
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(31_000);
    });
    expect(screen.getByRole('status').textContent).toBe('Major outage');
  });

  it('has a single h1 and labelled sections', async () => {
    await page(base());
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    expect(screen.getByRole('region', { name: 'Platform' })).toBeInTheDocument();
  });
});

describe('footer', () => {
  it.each([
    ['scheduled', /^Checked .* \(scheduled\)$/],
    ['manual', /^Checked .*, run manually by an admin$/],
    [null, /^Checked [^(]*\(\d\d:\d\d UTC\)$/],
  ] as const)('words probesTrigger %s', async (trigger, pattern) => {
    const { container } = await page(base({ probesTrigger: trigger }));
    expect(container.querySelector('.su-footer p')?.textContent).toMatch(pattern);
  });

  it('links the feeds and the JSON files', async () => {
    await page(base());
    const nav = screen.getByRole('navigation', { name: 'Feeds and data' });
    expect(within(nav).getByRole('link', { name: 'Atom feed' })).toHaveAttribute('href', '/api/status/feed.atom');
    expect(within(nav).getByRole('link', { name: 'RSS feed' })).toHaveAttribute('href', '/api/status/feed.rss');
    expect(within(nav).getByRole('link', { name: 'summary.json' })).toHaveAttribute('href', '/api/status/summary.json');
    expect(within(nav).getByRole('link', { name: 'status.json' })).toHaveAttribute('href', '/api/status/status.json');
  });

  it('shows no checked line when there is no summary', async () => {
    const { container } = await page({ ...base(), 'summary.json': { status: 503 } });
    expect(container.querySelector('.su-footer p')).toBeNull();
  });
});

describe('header', () => {
  it('links the app only for an http or https address', async () => {
    await page(base());
    expect(screen.getByRole('link', { name: 'Open the app' })).toHaveAttribute('href', 'https://app.example.com');
  });
});
