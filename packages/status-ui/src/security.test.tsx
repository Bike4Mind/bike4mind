import { render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StatusPage } from './StatusPage';
import { Markdown } from './components/Markdown';
import {
  NOW,
  component,
  detail,
  fakeSource,
  head,
  incidentsIndex,
  indexRow,
  summary,
  uptimeFile,
  okDays,
} from './__fixtures__/data';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

const IMG = '<img src=x onerror=alert(1)>';
const SCRIPT = '<script>alert(1)</script>';
const HOSTILE_BODY = [
  `${SCRIPT} ${IMG}`,
  '[js](javascript:alert(1)) [data](data:text/html,<b>x</b>) [evil](https://evil.example.net/phish)',
  '[ok](https://app.example.com/docs) [mail](mailto:attacker@example.net) [cred](https://user:pw@app.example.com/)',
  '[port](https://app.example.com:8443/) ![pic](https://app.example.com/x.png) <a href="https://evil.example.net">raw</a>',
].join('\n\n');

const hostileSummary = () =>
  summary({
    page: {
      title: `Status ${IMG}`,
      appUrl: 'https://app.example.com',
      linkHosts: ['app.example.com'],
      supportEmail: null,
    },
    groups: [{ slug: 'platform', name: `Platform ${SCRIPT}`, order: 0 }],
    components: [
      component({
        name: `Chat ${IMG}`,
        description: `<svg onload=alert(1)> ${SCRIPT}`,
        state: 'partial_outage',
        baseState: 'partial_outage',
      }),
      component({
        slug: 'vendor-row',
        name: 'Vendor',
        monitoring: 'vendor',
        externallyMonitored: false,
        vendor: {
          statusPageUrl: 'https://evil.example.net/status',
          upstream: { indicator: 'minor', checkedAt: '2026-11-23T19:39:00Z' },
        },
      }),
    ],
    activeIncidents: [
      head({
        title: `Incident ${IMG} ${SCRIPT}`,
        latestUpdates: [
          {
            id: 'u_x',
            at: '2026-11-23T19:30:00Z',
            status: 'identified',
            body: HOSTILE_BODY,
            edited: false,
            truncated: false,
          },
        ],
      }),
    ],
  });

function expectInert(container: HTMLElement) {
  expect(container.querySelector('script, img, svg[onload], iframe, object, embed, style')).toBeNull();
  expect(container.querySelectorAll('[onerror], [onload], [onclick]:not(.su-bar)')).toHaveLength(0);
  expect(container.innerHTML).not.toMatch(/<(script|img)\b/i);
  for (const anchor of container.querySelectorAll('a')) {
    const href = anchor.getAttribute('href') ?? '';
    expect(href).not.toMatch(/^\s*(javascript|data|vbscript):/i);
    if (anchor.getAttribute('target') === '_blank') {
      expect(anchor.getAttribute('rel')).toBe('noopener noreferrer nofollow');
    }
    if (/^https?:/.test(href) && !href.startsWith('https://app.example.com/')) {
      // Only feed, JSON and the app address may point elsewhere than an allowlisted host.
      expect(href).not.toContain('evil.example.net');
    }
  }
}

describe('hostile text and URL fields on the overview', () => {
  it('renders every text field as text and every link under the policy', async () => {
    const fake = fakeSource({
      'summary.json': hostileSummary(),
      'incidents.json': incidentsIndex([
        indexRow({ id: 'p3v9q2m7xa', title: `Past ${IMG}`, startedAt: '2026-11-22T10:00:00Z' }),
      ]),
      'uptime.json': uptimeFile(okDays()),
    });
    const { container } = render(
      <StatusPage dataSource={fake.source} permalinkBase="https://app.example.com/status" />
    );
    await screen.findByRole('status');
    expect(container.textContent).toContain(IMG);
    expect(container.textContent).toContain(SCRIPT);
    expectInert(container);
    const links = [...container.querySelectorAll('.su-latest a')].map(a => a.getAttribute('href'));
    expect(links).toEqual(['https://app.example.com/docs']);
    expect(screen.getByText('(app.example.com)')).toBeInTheDocument();
    expect(container.querySelector('a[href*="evil.example.net"]')).toBeNull();
    expect(container.querySelector('a[href^="mailto:"]')).toBeNull();
  });
});

describe('hostile fields on an incident page', () => {
  it('renders updates and the postmortem under the same policy', async () => {
    const file = detail({ title: `Title ${IMG}` });
    file.incident.updates[0].body = HOSTILE_BODY;
    file.postmortem = { url: 'https://evil.example.net/postmortem', body: HOSTILE_BODY, publishedAt: null };
    const fake = fakeSource({
      'summary.json': hostileSummary(),
      'incidents/k3v9q2m7xa.json': file,
    });
    const { container } = render(
      <StatusPage
        dataSource={fake.source}
        route={{ name: 'incident', id: 'k3v9q2m7xa' }}
        permalinkBase="https://app.example.com/status"
      />
    );
    await screen.findByRole('heading', { name: new RegExp('^Title ') });
    expectInert(container);
    expect(screen.queryByRole('link', { name: 'Read the postmortem' })).toBeNull();
    expect(container.querySelector('a[href*="evil.example.net"]')).toBeNull();
  });

  it('links an allowlisted postmortem with the full rel and its host', async () => {
    const file = detail();
    file.postmortem = { url: 'https://app.example.com/postmortem/1', body: null, publishedAt: null };
    const fake = fakeSource({ 'summary.json': summary(), 'incidents/k3v9q2m7xa.json': file });
    render(
      <StatusPage
        dataSource={fake.source}
        route={{ name: 'incident', id: 'k3v9q2m7xa' }}
        permalinkBase="https://app.example.com/status"
      />
    );
    const link = await screen.findByRole('link', { name: 'Read the postmortem' });
    expect(link).toHaveAttribute('rel', 'noopener noreferrer nofollow');
    expect(link).toHaveAttribute('href', 'https://app.example.com/postmortem/1');
  });
});

describe('summary fields the schema refuses', () => {
  it.each([
    [
      'an app url with a script scheme',
      (s: ReturnType<typeof summary>) => ({ ...s, page: { ...s.page, appUrl: 'javascript:alert(1)' } }),
    ],
    [
      'a vendor url that is not https',
      (s: ReturnType<typeof summary>) => ({
        ...s,
        components: [
          component({ monitoring: 'vendor', vendor: { statusPageUrl: 'http://evil.example.net', upstream: null } }),
        ],
      }),
    ],
  ])('shows the unavailable view for %s', async (_name, mutate) => {
    const fake = fakeSource({ 'summary.json': mutate(summary()) });
    const { container } = render(
      <StatusPage dataSource={fake.source} permalinkBase="https://app.example.com/status" />
    );
    await screen.findByRole('status');
    expect(screen.getByRole('status').textContent).toBe('Status data unavailable');
    expect(container.querySelector('a[href^="javascript"]')).toBeNull();
  });
});

describe('Markdown component on its own', () => {
  it('never produces HTML from text that looks like HTML', () => {
    const { container } = render(<Markdown source={HOSTILE_BODY} linkHosts={['app.example.com']} />);
    expectInert(container);
  });

  it('allows mailto only for the configured support address', () => {
    const { container } = render(
      <Markdown
        source="[mail](mailto:help@example.com) [bad](mailto:other@example.com)"
        linkHosts={[]}
        supportEmail="help@example.com"
      />
    );
    expect([...container.querySelectorAll('a')].map(a => a.getAttribute('href'))).toEqual(['mailto:help@example.com']);
  });
});
