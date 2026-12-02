import { fireEvent, render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getThemeConfig } from '@client/app/utils/themes';
import type { IssueFilingStatus } from '@client/app/hooks/data/admin';

const mocks = vi.hoisted(() => ({ navigate: vi.fn() }));
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => mocks.navigate }));
vi.mock('@client/app/premium-generated/premiumRoutes.generated', () => ({ premiumRoutes: [] }));

import { IssueFilingStatusLine } from './IssueFilingStatusLine';

const appTheme = extendTheme({ ...getThemeConfig() });
const TestWrapper = ({ children }: { children: React.ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

const status = (overrides: Partial<IssueFilingStatus> = {}): IssueFilingStatus => ({
  stage: 'test',
  enabled: true,
  dryRun: false,
  severityThreshold: 'high',
  maxIssuesPerScan: 20,
  github: { connected: true, repo: 'acme/tracker', check: { ok: true } },
  recentRuns: [],
  latestRunPerSource: [],
  ...overrides,
});

const renderLine = (value: IssueFilingStatus | null | undefined, unfiledCount: number | null = null) =>
  render(<IssueFilingStatusLine status={value} unfiledCount={unfiledCount} />, { wrapper: TestWrapper });

const line = () => screen.getByTestId('security-issue-filing-status');

describe('IssueFilingStatusLine', () => {
  beforeEach(() => mocks.navigate.mockReset());

  it.each([
    ['loading', undefined],
    ['not deployed or failed', null],
  ])('renders nothing while the status is %s', (_state, value) => {
    const { container } = renderLine(value);
    expect(container).toBeEmptyDOMElement();
  });

  describe('filing off', () => {
    it('warns, counts what is not filed and links to setup', () => {
      renderLine(status({ enabled: false }), 7);
      expect(line()).toHaveAttribute('data-state', 'off');
      expect(line()).toHaveTextContent("Issue filing is off. 7 findings at high or above aren't being filed.");
      fireEvent.click(screen.getByTestId('security-issue-filing-status-setup-btn'));
      expect(mocks.navigate).toHaveBeenCalledWith({ href: '/admin/ext/issue-filing' });
    });

    it('names the critical threshold and a single finding', () => {
      renderLine(status({ enabled: false, severityThreshold: 'critical' }), 1);
      expect(line()).toHaveTextContent("1 finding at critical isn't being filed.");
    });

    it.each([null, 0])('leaves the count out when it is %s', count => {
      renderLine(status({ enabled: false }), count);
      expect(line()).toHaveTextContent('Issue filing is off.');
      expect(line()).not.toHaveTextContent('being filed');
    });

    it('leaves a modified click to the browser', () => {
      renderLine(status({ enabled: false }));
      const button = screen.getByTestId('security-issue-filing-status-setup-btn');
      expect(button).toHaveAttribute('href', '/admin/ext/issue-filing');
      fireEvent.click(button, { metaKey: true });
      expect(mocks.navigate).not.toHaveBeenCalled();
    });
  });

  it.each([
    ['there is no connection', { connected: false, repo: 'acme/tracker', check: null }],
    ['the repository check failed', { connected: true, repo: 'acme/tracker', check: { ok: false, reason: 'public' } }],
  ] as const)('says filing cannot reach its repository when %s', (_why, github) => {
    renderLine(status({ github }), 4);
    expect(line()).toHaveAttribute('data-state', 'blocked');
    expect(line()).toHaveTextContent("Issue filing can't reach its repository.");
    expect(line()).not.toHaveTextContent('being filed');
    expect(screen.getByTestId('security-issue-filing-status-setup-btn')).toBeInTheDocument();
  });

  describe('filing on', () => {
    it('shows the scope, the last run and the ways out', () => {
      renderLine(
        status({
          recentRuns: [
            {
              scanSource: 'cloud',
              status: 'completed',
              dryRun: false,
              findingCount: 1,
              startedAt: '2026-11-02T10:00:00.000Z',
            },
          ],
        })
      );
      expect(line()).toHaveAttribute('data-state', 'on');
      expect(screen.getByTestId('security-issue-filing-status-on-chip')).toHaveTextContent('Filing on');
      expect(screen.queryByTestId('security-issue-filing-status-dry-run-chip')).not.toBeInTheDocument();
      expect(line()).toHaveTextContent('High and above, up to 20 issues per scan');
      expect(screen.getByTestId('security-issue-filing-status-last-run')).toHaveTextContent(/^Last run /);

      const github = screen.getByTestId('security-issue-filing-status-github-link');
      expect(github).toHaveTextContent('Open issues in GitHub');
      expect(github).toHaveAttribute(
        'href',
        'https://github.com/acme/tracker/issues?q=is%3Aissue+is%3Aopen+label%3Aauto-triage'
      );
      expect(github).toHaveAttribute('target', '_blank');
      expect(github).toHaveAttribute('rel', 'noopener noreferrer');

      fireEvent.click(screen.getByTestId('security-issue-filing-status-manage-link'));
      expect(mocks.navigate).toHaveBeenCalledWith({ href: '/admin/ext/issue-filing' });
    });

    it('marks a dry run and reads a critical-only scope', () => {
      renderLine(status({ dryRun: true, severityThreshold: 'critical', maxIssuesPerScan: 1 }));
      expect(screen.getByTestId('security-issue-filing-status-dry-run-chip')).toHaveTextContent('Dry run');
      expect(line()).toHaveTextContent('Critical only, up to 1 issue per scan');
    });

    it('drops the GitHub link without a repository and the last run without runs', () => {
      renderLine(status({ github: { connected: true, repo: null, check: null, checkError: true } }));
      expect(line()).toHaveAttribute('data-state', 'on');
      expect(screen.queryByTestId('security-issue-filing-status-github-link')).not.toBeInTheDocument();
      expect(screen.queryByTestId('security-issue-filing-status-last-run')).not.toBeInTheDocument();
      expect(screen.getByTestId('security-issue-filing-status-manage-link')).toBeInTheDocument();
    });
  });
});
