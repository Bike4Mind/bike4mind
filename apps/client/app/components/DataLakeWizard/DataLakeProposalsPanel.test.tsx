import type { ReactNode } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act, cleanup } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import type { IDataLakeProposalDocument } from '@bike4mind/common';
import { DataLakeProposalsPanel } from './DataLakeProposalsPanel';

const appTheme = extendTheme({ ...getThemeConfig() });
const Wrapper = ({ children }: { children: ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

const proposal = (over: Partial<IDataLakeProposalDocument> = {}): IDataLakeProposalDocument =>
  ({
    id: 'prop-1',
    dataLakeId: 'lake-1',
    status: 'pending',
    sourceUrl: 'https://example.com/report',
    canonicalSourceKey: 'https://example.com/report',
    title: 'Quarterly report',
    excerpt: 'a sample of the source text',
    proposedTags: ['finance'],
    provenance: { producer: 'research_run', query: 'quarterly filings', retrievedAt: new Date('2026-08-01') },
    ...over,
  }) as IDataLakeProposalDocument;

const renderPanel = (props: Partial<React.ComponentProps<typeof DataLakeProposalsPanel>> = {}) => {
  const onApprove = vi.fn();
  const onDecline = vi.fn();
  const view = render(
    <Wrapper>
      <DataLakeProposalsPanel
        proposals={[proposal()]}
        isLoading={false}
        error={null}
        onApprove={onApprove}
        onDecline={onDecline}
        {...props}
      />
    </Wrapper>
  );
  return { onApprove, onDecline, ...view };
};

describe('DataLakeProposalsPanel', () => {
  it('shows the source, provenance and proposed tags a reviewer decides from', () => {
    renderPanel();

    expect(screen.getByTestId('datalake-proposal-source')).toHaveAttribute('href', 'https://example.com/report');
    // The producer is a machine token on the row; it renders into an English sentence here, so a
    // reviewer reads "a research run" rather than "research_run".
    expect(screen.getByTestId('datalake-proposal-provenance').textContent).toContain('Found by a research run');
    expect(screen.getByTestId('datalake-proposal-provenance').textContent).toContain('quarterly filings');
    expect(screen.getByTestId('datalake-proposal-tag')).toHaveTextContent('finance');
  });

  it('names the feed a proposal came from by origin and path only', () => {
    renderPanel({
      proposals: [
        proposal({
          provenance: {
            producer: 'research_run',
            retrievedAt: new Date('2026-08-01'),
            feedUrl: 'https://example.com/news/feed.xml',
          },
        }),
      ],
    });
    expect(screen.getByTestId('datalake-proposal-feed-source').textContent).toBe(
      'from feed https://example.com/news/feed.xml'
    );
  });

  describe('review reason line', () => {
    const withReason = (reviewReason: NonNullable<IDataLakeProposalDocument['provenance']['reviewReason']>) =>
      renderPanel({
        proposals: [
          proposal({
            provenance: { producer: 'research_run', retrievedAt: new Date('2026-08-01'), reviewReason },
          }),
        ],
      });

    it('names the rule condition that matched, quoting and joining several with a comma', () => {
      withReason({ kind: 'rule_match', conditions: ['it is a press release', 'the author is an employee'] });
      expect(screen.getByTestId('datalake-proposal-review-reason').textContent).toBe(
        'Sent to review: matched "it is a press release", "the author is an employee"'
      );
    });

    it('says which condition could not be checked', () => {
      withReason({ kind: 'rule_undetermined', conditions: ['the author is an employee'] });
      expect(screen.getByTestId('datalake-proposal-review-reason').textContent).toBe(
        'Sent to review: could not tell whether "the author is an employee" applies'
      );
    });

    it('joins several undetermined conditions with "or"', () => {
      withReason({ kind: 'rule_undetermined', conditions: ['it is a press release', 'the author is an employee'] });
      expect(screen.getByTestId('datalake-proposal-review-reason').textContent).toBe(
        'Sent to review: could not tell whether "it is a press release" or "the author is an employee" applies'
      );
    });

    it('says the rule check failed without naming a condition', () => {
      withReason({ kind: 'rule_check_failed' });
      expect(screen.getByTestId('datalake-proposal-review-reason').textContent).toBe(
        'Sent to review: the rule check failed'
      );
    });

    it('shows no reason line for a proposal that was not sent by a rule', () => {
      renderPanel();
      expect(screen.queryByTestId('datalake-proposal-review-reason')).toBeNull();
    });
  });

  it('shows no feed line for a proposal that did not come from a feed', () => {
    renderPanel();
    expect(screen.queryByTestId('datalake-proposal-feed-source')).toBeNull();
  });

  // `producer` is free-form by design, so an unmapped one must still say something rather than
  // rendering blank.
  it('falls back to the raw producer token for a producer it has no name for', () => {
    renderPanel({
      proposals: [proposal({ provenance: { producer: 'some_future_crawler', retrievedAt: new Date() } })],
    });
    expect(screen.getByTestId('datalake-proposal-provenance').textContent).toContain('Found by some_future_crawler');
  });

  it('frames the excerpt as source text that has not been reviewed', () => {
    renderPanel();

    const excerpt = screen.getByTestId('datalake-proposal-excerpt');
    expect(excerpt.textContent).toContain('not yet reviewed');
    expect(excerpt.textContent).toContain('a sample of the source text');
  });

  it('opens the source in a new tab without leaking the referrer', () => {
    renderPanel();

    const link = screen.getByTestId('datalake-proposal-source');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link.getAttribute('rel')).toContain('noopener');
    expect(link.getAttribute('rel')).toContain('noreferrer');
  });

  it('approves one proposal at a time - there is no bulk or auto approve control', () => {
    const { onApprove } = renderPanel({ proposals: [proposal(), proposal({ id: 'prop-2' })] });

    expect(screen.getAllByTestId('datalake-proposal-approve-btn')).toHaveLength(2);
    fireEvent.click(screen.getAllByTestId('datalake-proposal-approve-btn')[0]);

    expect(onApprove).toHaveBeenCalledWith('prop-1');
  });

  describe('card layout', () => {
    it('leads with the source host, without www, above the title', () => {
      renderPanel({ proposals: [proposal({ sourceUrl: 'https://www.Example.com/a/b?x=1' })] });

      expect(screen.getByTestId('datalake-proposal-host')).toHaveTextContent('example.com');
      expect(screen.getByTestId('datalake-proposal-title')).toHaveTextContent('Quarterly report');
    });

    it('shows the lead of an old row whose excerpt starts with navigation boilerplate', () => {
      const body =
        'Revenue grew twelve percent in the quarter as demand for the new product line exceeded every forecast. A second sentence follows. A third sentence is cut.';
      renderPanel({ proposals: [proposal({ excerpt: `Home\nAbout\nMenu\n${body}` })] });

      const text = screen.getByTestId('datalake-proposal-excerpt-text').textContent ?? '';
      expect(text).toContain('Revenue grew twelve percent');
      expect(text).not.toContain('Menu');
      expect(text).not.toContain('third sentence');
    });

    it('says adding counts toward lake spend, not credits', () => {
      renderPanel();
      expect(screen.getByTestId('datalake-proposal-cost-line')).toHaveTextContent(
        "Adding it counts toward this lake's indexing spend. It does not use credits."
      );
    });

    it('offers Add to lake and Skip', () => {
      renderPanel();
      expect(screen.getByTestId('datalake-proposal-approve-btn')).toHaveTextContent('Add to lake');
      expect(screen.getByTestId('datalake-proposal-decline-btn')).toHaveTextContent('Skip');
    });
  });

  describe('site list controls', () => {
    const config = (over: Record<string, unknown> = {}) => ({
      id: 'cfg-1',
      name: 'Main',
      trustedDomains: [] as string[],
      reviewDomains: [] as string[],
      blockedDomains: [] as string[],
      ...over,
    });
    const withLists = (props: Partial<React.ComponentProps<typeof DataLakeProposalsPanel>> = {}) => {
      const onMoveSite = vi.fn();
      const view = renderPanel({ configs: [config()], onMoveSite, ...props });
      return { ...view, onMoveSite };
    };

    it('shows Not on any list and both move buttons for an unlisted host', () => {
      withLists();
      expect(screen.getByTestId('datalake-proposal-list-chip')).toHaveTextContent('Not on any list');
      expect(screen.getByTestId('datalake-proposal-always-btn')).toHaveTextContent('Always use example.com');
      expect(screen.getByTestId('datalake-proposal-never-btn')).toHaveTextContent('Never use example.com');
    });

    it("shows the list of an exact host and hides that list's button", () => {
      withLists({ configs: [config({ trustedDomains: ['example.com'] })] });
      expect(screen.getByTestId('datalake-proposal-list-chip')).toHaveTextContent('Always use');
      expect(screen.queryByTestId('datalake-proposal-always-btn')).toBeNull();
      expect(screen.getByTestId('datalake-proposal-never-btn')).toBeInTheDocument();
    });

    it('shows the parent list for a subdomain of a trusted parent', () => {
      withLists({
        proposals: [proposal({ sourceUrl: 'https://blog.example.com/p' })],
        configs: [config({ trustedDomains: ['example.com'] })],
      });
      expect(screen.getByTestId('datalake-proposal-list-chip')).toHaveTextContent('Always use');
    });

    it('lets a blocked parent win', () => {
      withLists({
        proposals: [proposal({ sourceUrl: 'https://blog.example.com/p' })],
        configs: [config({ trustedDomains: ['blog.example.com'], blockedDomains: ['example.com'] })],
      });
      expect(screen.getByTestId('datalake-proposal-list-chip')).toHaveTextContent('Never use');
      expect(screen.queryByTestId('datalake-proposal-never-btn')).toBeNull();
    });

    it('offers neither move when a blocked parent covers the host', () => {
      withLists({
        proposals: [proposal({ sourceUrl: 'https://blog.example.com/p' })],
        configs: [config({ blockedDomains: ['example.com'] })],
      });
      expect(screen.queryByTestId('datalake-proposal-never-btn')).toBeNull();
      expect(screen.queryByTestId('datalake-proposal-always-btn')).toBeNull();
    });

    it('keeps Always use for a host that is itself blocked', () => {
      withLists({
        proposals: [proposal({ sourceUrl: 'https://blog.example.com/p' })],
        configs: [config({ blockedDomains: ['blog.example.com'] })],
      });
      expect(screen.queryByTestId('datalake-proposal-never-btn')).toBeNull();
      expect(screen.getByTestId('datalake-proposal-always-btn')).toBeInTheDocument();
    });

    it('hides the controls when the proposal did not come from a research run', () => {
      withLists({
        proposals: [proposal({ provenance: { producer: 'slack', retrievedAt: new Date('2026-08-01') } })],
      });
      expect(screen.queryByTestId('datalake-proposal-list-chip')).toBeNull();
      expect(screen.queryByTestId('datalake-proposal-always-btn')).toBeNull();
    });

    it('hides the controls without a move handler or without any configuration', () => {
      renderPanel({ configs: [config()] });
      expect(screen.queryByTestId('datalake-proposal-always-btn')).toBeNull();
      cleanup();
      renderPanel({ configs: [], onMoveSite: vi.fn() });
      expect(screen.queryByTestId('datalake-proposal-always-btn')).toBeNull();
    });

    it('moves with the configId carried on the proposal', () => {
      const { onMoveSite } = withLists({
        proposals: [
          proposal({
            provenance: { producer: 'research_run', configId: 'cfg-2', retrievedAt: new Date('2026-08-01') },
          }),
        ],
        configs: [config(), config({ id: 'cfg-2', name: 'Second' })],
      });
      fireEvent.click(screen.getByTestId('datalake-proposal-never-btn'));
      expect(onMoveSite).toHaveBeenCalledWith({ configId: 'cfg-2', domain: 'example.com', list: 'blocked' });
    });

    it('resolves an older proposal through its run', () => {
      const { onMoveSite } = withLists({
        proposals: [
          proposal({ provenance: { producer: 'research_run', runId: 'run-9', retrievedAt: new Date('2026-08-01') } }),
        ],
        configs: [config(), config({ id: 'cfg-2', name: 'Second' })],
        runs: [{ id: 'run-9', configId: 'cfg-2' }],
      });
      fireEvent.click(screen.getByTestId('datalake-proposal-always-btn'));
      expect(onMoveSite).toHaveBeenCalledWith({ configId: 'cfg-2', domain: 'example.com', list: 'trusted' });
    });

    it('falls back to the only configuration', () => {
      const { onMoveSite } = withLists();
      fireEvent.click(screen.getByTestId('datalake-proposal-always-btn'));
      expect(onMoveSite).toHaveBeenCalledWith({ configId: 'cfg-1', domain: 'example.com', list: 'trusted' });
    });

    it('asks which configuration when there are several and none can be told', () => {
      const { onMoveSite } = withLists({ configs: [config(), config({ id: 'cfg-2', name: 'Second' })] });
      expect(screen.queryByTestId('datalake-proposal-list-chip')).toBeNull();
      fireEvent.click(screen.getByTestId('datalake-proposal-never-btn'));
      expect(onMoveSite).not.toHaveBeenCalled();
      expect(screen.getByTestId('datalake-proposal-config-menu')).toHaveTextContent('Which configuration?');
      fireEvent.click(screen.getByTestId('datalake-proposal-config-option-cfg-2'));
      expect(onMoveSite).toHaveBeenCalledWith({ configId: 'cfg-2', domain: 'example.com', list: 'blocked' });
    });
  });

  describe('skip', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it('is one click, with no reason input, and declines when the window ends', () => {
      const { onDecline } = renderPanel();
      fireEvent.click(screen.getByTestId('datalake-proposal-decline-btn'));

      expect(screen.queryByTestId('datalake-proposal-decline-reason')).toBeNull();
      expect(screen.queryByTestId('datalake-proposal-decline-confirm-btn')).toBeNull();
      expect(screen.getByTestId('datalake-proposal-skipped')).toBeInTheDocument();
      expect(onDecline).not.toHaveBeenCalled();

      act(() => {
        vi.advanceTimersByTime(6000);
      });
      expect(onDecline).toHaveBeenCalledTimes(1);
      expect(onDecline).toHaveBeenCalledWith('prop-1', undefined);
    });

    it('sends the tapped reason with the decline, once', () => {
      const { onDecline } = renderPanel();
      fireEvent.click(screen.getByTestId('datalake-proposal-decline-btn'));
      fireEvent.click(screen.getByTestId('datalake-proposal-reason-chip-too-old'));

      expect(onDecline).toHaveBeenCalledWith('prop-1', 'Too old');
      act(() => {
        vi.advanceTimersByTime(7000);
      });
      expect(onDecline).toHaveBeenCalledTimes(1);
    });

    it('sends a held decline when the panel unmounts', () => {
      const { onDecline, unmount } = renderPanel();
      fireEvent.click(screen.getByTestId('datalake-proposal-decline-btn'));
      unmount();
      expect(onDecline).toHaveBeenCalledWith('prop-1', undefined);
    });
  });

  describe('teaching the site lists', () => {
    beforeEach(() => {
      try {
        window.localStorage.clear();
      } catch {
        // storage unavailable
      }
    });
    const lists = { trustedDomains: [] as string[], reviewDomains: [] as string[], blockedDomains: [] as string[] };
    const setup = (hostCounts: Record<string, { approved: number; declined: number }>, extra = {}) => {
      const onMoveSite = vi.fn();
      const view = renderPanel({
        configs: [{ id: 'cfg-1', name: 'Main', ...lists, ...extra }],
        hostCounts,
        onMoveSite,
        proposals: [proposal({ id: 'p1' }), proposal({ id: 'p2' })],
      });
      return { ...view, onMoveSite };
    };

    it('offers Never use at the second skip from a host, not the first', () => {
      setup({ 'example.com': { approved: 0, declined: 0 } });
      fireEvent.click(screen.getAllByTestId('datalake-proposal-decline-btn')[0]);
      expect(screen.queryByTestId('datalake-proposal-offer')).toBeNull();
    });

    it('counts the skip in progress on top of the fetched count', () => {
      const { onMoveSite } = setup({ 'example.com': { approved: 0, declined: 1 } });
      fireEvent.click(screen.getAllByTestId('datalake-proposal-decline-btn')[0]);

      expect(screen.getByTestId('datalake-proposal-offer')).toHaveTextContent(
        'You have skipped 2 items from example.com. Never use it?'
      );
      expect(onMoveSite).not.toHaveBeenCalled();
      fireEvent.click(screen.getByTestId('datalake-proposal-offer-accept-btn'));
      expect(onMoveSite).toHaveBeenCalledWith(
        { configId: 'cfg-1', domain: 'example.com', list: 'blocked' },
        { onSuccess: expect.any(Function) }
      );
    });

    it('keeps the offer until the move reports success', () => {
      const { onMoveSite } = setup({ 'example.com': { approved: 0, declined: 1 } });
      fireEvent.click(screen.getAllByTestId('datalake-proposal-decline-btn')[0]);
      fireEvent.click(screen.getByTestId('datalake-proposal-offer-accept-btn'));

      expect(screen.getByTestId('datalake-proposal-offer')).toBeInTheDocument();
      act(() => onMoveSite.mock.calls[0][1].onSuccess());
      expect(screen.queryByTestId('datalake-proposal-offer')).toBeNull();
    });

    it('keeps a skip the server has not seen in the count across a refetch caused by an approval', () => {
      const props = {
        isLoading: false,
        error: null,
        onApprove: vi.fn(),
        onDecline: vi.fn(),
        configs: [{ id: 'cfg-1', name: 'Main', ...lists }],
        onMoveSite: vi.fn(),
      };
      const draw = (hostCounts: Record<string, { approved: number; declined: number }>, ids: string[]) => (
        <Wrapper>
          <DataLakeProposalsPanel
            {...props}
            hostCounts={hostCounts}
            proposals={ids.map(id =>
              proposal({ id, sourceUrl: id === 'other' ? 'https://elsewhere.org/a' : 'https://example.com/a' })
            )}
          />
        </Wrapper>
      );
      const { rerender } = render(draw({}, ['s1', 'other', 's2']));
      fireEvent.click(screen.getAllByTestId('datalake-proposal-decline-btn')[0]);
      fireEvent.click(screen.getAllByTestId('datalake-proposal-approve-btn')[0]);

      // The approval left the queue and the refetched counts do not include the still-held skip.
      rerender(draw({ 'elsewhere.org': { approved: 1, declined: 0 } }, ['s1', 's2']));
      fireEvent.click(screen.getAllByTestId('datalake-proposal-decline-btn')[0]);

      expect(screen.getByTestId('datalake-proposal-offer')).toHaveTextContent('skipped 2 items from example.com');
    });

    it('counts two skips in one sitting without double counting', () => {
      setup({});
      fireEvent.click(screen.getAllByTestId('datalake-proposal-decline-btn')[0]);
      expect(screen.queryByTestId('datalake-proposal-offer')).toBeNull();
      fireEvent.click(screen.getAllByTestId('datalake-proposal-decline-btn')[0]);
      expect(screen.getByTestId('datalake-proposal-offer')).toHaveTextContent('skipped 2 items');
    });

    it('remembers Not now for that lake, host and offer', () => {
      setup({ 'example.com': { approved: 0, declined: 2 } });
      fireEvent.click(screen.getAllByTestId('datalake-proposal-decline-btn')[0]);
      fireEvent.click(screen.getByTestId('datalake-proposal-offer-dismiss-btn'));
      expect(screen.queryByTestId('datalake-proposal-offer')).toBeNull();
      expect(window.localStorage.getItem('b4m:lakeSiteOffer:lake-1:example.com:never')).toBe('1');

      cleanup();
      setup({ 'example.com': { approved: 0, declined: 2 } });
      fireEvent.click(screen.getAllByTestId('datalake-proposal-decline-btn')[0]);
      expect(screen.queryByTestId('datalake-proposal-offer')).toBeNull();
    });

    it('does not offer when the host is already on a list', () => {
      setup({ 'example.com': { approved: 0, declined: 5 } }, { reviewDomains: ['example.com'] });
      fireEvent.click(screen.getAllByTestId('datalake-proposal-decline-btn')[0]);
      expect(screen.queryByTestId('datalake-proposal-offer')).toBeNull();
    });

    it('offers Always use once the second approval has left the queue', () => {
      const onMoveSite = vi.fn();
      const props = {
        isLoading: false,
        error: null,
        onApprove: vi.fn(),
        onDecline: vi.fn(),
        configs: [{ id: 'cfg-1', name: 'Main', ...lists }],
        hostCounts: { 'example.com': { approved: 1, declined: 0 } },
        onMoveSite,
      };
      const { rerender } = render(
        <Wrapper>
          <DataLakeProposalsPanel {...props} proposals={[proposal({ id: 'p1' })]} />
        </Wrapper>
      );
      fireEvent.click(screen.getByTestId('datalake-proposal-approve-btn'));
      expect(screen.queryByTestId('datalake-proposal-offer')).toBeNull();

      rerender(
        <Wrapper>
          <DataLakeProposalsPanel {...props} proposals={[]} />
        </Wrapper>
      );
      expect(screen.getByTestId('datalake-proposal-offer')).toHaveTextContent(
        'You have added 2 items from example.com. Always use it?'
      );
      fireEvent.click(screen.getByTestId('datalake-proposal-offer-accept-btn'));
      expect(onMoveSite).toHaveBeenCalledWith(
        { configId: 'cfg-1', domain: 'example.com', list: 'trusted' },
        { onSuccess: expect.any(Function) }
      );
    });

    it('gives no approval offer at the first approval', () => {
      const props = {
        isLoading: false,
        error: null,
        onApprove: vi.fn(),
        onDecline: vi.fn(),
        configs: [{ id: 'cfg-1', name: 'Main', ...lists }],
        hostCounts: {},
        onMoveSite: vi.fn(),
      };
      const { rerender } = render(
        <Wrapper>
          <DataLakeProposalsPanel {...props} proposals={[proposal({ id: 'p1' })]} />
        </Wrapper>
      );
      fireEvent.click(screen.getByTestId('datalake-proposal-approve-btn'));
      rerender(
        <Wrapper>
          <DataLakeProposalsPanel {...props} proposals={[]} />
        </Wrapper>
      );
      expect(screen.queryByTestId('datalake-proposal-offer')).toBeNull();
    });

    it('gives no offer when the move is not available', () => {
      renderPanel({
        hostCounts: { 'example.com': { approved: 0, declined: 5 } },
        configs: [],
        onMoveSite: vi.fn(),
      });
      fireEvent.click(screen.getByTestId('datalake-proposal-decline-btn'));
      expect(screen.queryByTestId('datalake-proposal-offer')).toBeNull();
    });
  });
  it('explains what each action actually does', () => {
    renderPanel();

    // Adding is a live outbound fetch and skipping is remembered - neither is guessable from the
    // button labels alone.
    expect(screen.getByTestId('datalake-proposals-help')).toHaveTextContent(/Adding fetches the page now/);
    expect(screen.getByTestId('datalake-proposals-help')).toHaveTextContent(/Skipping is remembered/);
  });

  it('reads as caught up rather than broken when the queue is empty', () => {
    renderPanel({ proposals: [] });

    expect(screen.getByTestId('datalake-proposals-empty')).toHaveTextContent(/Nothing is waiting for review/);
    expect(screen.getByTestId('datalake-proposals-empty')).toHaveTextContent(
      /unless a research configuration adds results from its trusted sites automatically/
    );
  });

  it('flags a source a reviewer previously declined rather than hiding it', () => {
    renderPanel({ proposals: [proposal({ priorDisposition: 'declined' })] });

    expect(screen.getByTestId('datalake-proposal-previously-declined')).toBeInTheDocument();
  });

  it('flags a re-proposed approved source without claiming why it came back', () => {
    renderPanel({ proposals: [proposal({ priorDisposition: 'approved' })] });

    // Either its text changed or the admitted file left the lake - the chip must not assert one.
    expect(screen.getByTestId('datalake-proposal-previously-approved')).toHaveTextContent('Previously approved');
  });

  it('labels the score as relevance and shows the reason behind it', () => {
    renderPanel({ proposals: [proposal({ confidence: 0.62, rationale: 'covers the Q3 filings' })] });

    expect(screen.getByTestId('datalake-proposal-confidence')).toHaveTextContent('Relevance 62%');
    expect(screen.getByTestId('datalake-proposal-rationale')).toHaveTextContent('covers the Q3 filings');
  });

  it('omits the reason when the producer gave none', () => {
    renderPanel({ proposals: [proposal({ confidence: 0.62 })] });

    expect(screen.queryByTestId('datalake-proposal-rationale')).not.toBeInTheDocument();
  });

  it('says the proposed tags are suggestions that approval does not apply', () => {
    renderPanel();

    expect(screen.getByTestId('datalake-proposal-tags')).toHaveTextContent(/not applied/);
    expect(screen.getByTestId('datalake-proposals-help')).toHaveTextContent(/suggested tags are not applied/);
  });

  it('collapses a long excerpt until the reviewer asks for the rest', () => {
    const long = `${'The quick brown fox jumps over the lazy dog again and again, '.repeat(6)}END`;
    renderPanel({ proposals: [proposal({ excerpt: long })] });

    expect(screen.getByTestId('datalake-proposal-excerpt-text').textContent).not.toContain('END');
    fireEvent.click(screen.getByTestId('datalake-proposal-excerpt-toggle'));
    expect(screen.getByTestId('datalake-proposal-excerpt-text').textContent).toContain('END');
    expect(screen.getByTestId('datalake-proposal-excerpt-toggle')).toHaveTextContent('Show less');
  });

  it('shows a short excerpt whole, with no toggle', () => {
    renderPanel();

    expect(screen.queryByTestId('datalake-proposal-excerpt-toggle')).not.toBeInTheDocument();
  });

  it('orders by relevance by default, unscored last, and can switch to newest first', () => {
    renderPanel({
      proposals: [
        proposal({ id: 'new-unscored', title: 'Unscored' }),
        proposal({ id: 'mid', title: 'Mid', confidence: 0.5 }),
        proposal({ id: 'top', title: 'Top', confidence: 0.9 }),
      ],
    });
    const titles = () => screen.getAllByTestId('datalake-proposal-title').map(t => t.textContent);

    expect(titles()).toEqual(['Top', 'Mid', 'Unscored']);

    fireEvent.click(screen.getByRole('combobox', { name: 'Sort proposals' }));
    fireEvent.click(screen.getByRole('option', { name: 'Newest first' }));
    expect(titles()).toEqual(['Unscored', 'Mid', 'Top']);
  });

  it('switches between the pending queue and declined proposals', () => {
    const onViewChange = vi.fn();
    renderPanel({ onViewChange });

    fireEvent.click(screen.getByTestId('datalake-proposals-view-declined'));

    expect(onViewChange).toHaveBeenCalledWith('declined');
  });

  it('shows a declined proposal with its reason and restores it', () => {
    const onRestore = vi.fn();
    renderPanel({
      view: 'declined',
      onViewChange: vi.fn(),
      onRestore,
      proposals: [
        proposal({
          status: 'declined',
          excerpt: null,
          declineReason: 'paywalled',
          reviewedAt: new Date('2026-09-01'),
        }),
      ],
    });

    expect(screen.getByTestId('datalake-proposal-decline-record')).toHaveTextContent('paywalled');
    expect(screen.queryByTestId('datalake-proposal-approve-btn')).not.toBeInTheDocument();
    expect(screen.queryByTestId('datalake-proposals-sort')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('datalake-proposal-restore-btn'));

    expect(onRestore).toHaveBeenCalledWith('prop-1');
  });

  it('disables restore on an older tombstone a later decline of the same source superseded', () => {
    renderPanel({
      view: 'declined',
      onRestore: vi.fn(),
      proposals: [
        proposal({ id: 'newer', status: 'declined', excerpt: null }),
        proposal({ id: 'older', status: 'declined', excerpt: null }),
      ],
    });

    const [newer, older] = screen.getAllByTestId('datalake-proposal-restore-btn');
    expect(newer).not.toBeDisabled();
    expect(older).toBeDisabled();
    expect(screen.getAllByTestId('datalake-proposal-superseded')).toHaveLength(1);
  });

  it('disables restore on a declined row whose source now has a newer pending proposal', () => {
    renderPanel({
      view: 'declined',
      onRestore: vi.fn(),
      proposals: [proposal({ id: 'declined-1', status: 'declined', excerpt: null })],
      pendingCanonicalSourceKeys: new Set(['https://example.com/report']),
    });

    expect(screen.getByTestId('datalake-proposal-restore-btn')).toBeDisabled();
    expect(screen.getByTestId('datalake-proposal-superseded')).toBeInTheDocument();
  });

  it('leaves restore enabled on a declined row whose source has no pending proposal', () => {
    renderPanel({
      view: 'declined',
      onRestore: vi.fn(),
      proposals: [proposal({ id: 'declined-1', status: 'declined', excerpt: null })],
      pendingCanonicalSourceKeys: new Set(['https://example.com/some-other-report']),
    });

    expect(screen.getByTestId('datalake-proposal-restore-btn')).not.toBeDisabled();
    expect(screen.queryByTestId('datalake-proposal-superseded')).not.toBeInTheDocument();
  });

  it('reads as empty, not caught up, when nothing has been declined', () => {
    renderPanel({ view: 'declined', onViewChange: vi.fn(), proposals: [] });

    expect(screen.getByTestId('datalake-proposals-empty')).toHaveTextContent(/Nothing has been declined/);
    // The toggle survives an empty view, so the reviewer can get back.
    expect(screen.getByTestId('datalake-proposals-view-pending')).toBeInTheDocument();
  });

  it('omits confidence entirely when the producer supplied none', () => {
    renderPanel();

    expect(screen.queryByTestId('datalake-proposal-confidence')).not.toBeInTheDocument();
  });

  it('renders an empty queue as an explanation, not an error', () => {
    renderPanel({ proposals: [] });

    expect(screen.getByTestId('datalake-proposals-empty')).toBeInTheDocument();
  });

  it('renders loading and error states', () => {
    const { unmount } = render(
      <Wrapper>
        <DataLakeProposalsPanel proposals={undefined} isLoading error={null} onApprove={vi.fn()} onDecline={vi.fn()} />
      </Wrapper>
    );
    expect(screen.getByTestId('datalake-proposals-loading')).toBeInTheDocument();
    unmount();

    render(
      <Wrapper>
        <DataLakeProposalsPanel
          proposals={undefined}
          isLoading={false}
          error={new Error('boom')}
          onApprove={vi.fn()}
          onDecline={vi.fn()}
        />
      </Wrapper>
    );
    expect(screen.getByTestId('datalake-proposals-error')).toBeInTheDocument();
  });
});
