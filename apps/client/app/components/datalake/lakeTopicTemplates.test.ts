import { describe, it, expect } from 'vitest';
import {
  LAKE_TOPIC_TEMPLATES,
  getLakeTopicTemplate,
  topicFeedUrlIssue,
  topicQueryIssue,
  topicResearchInput,
  topicSummaryLine,
  topicUnlistedIssue,
} from './lakeTopicTemplates';

describe('LAKE_TOPIC_TEMPLATES', () => {
  it('offers the four templates in order', () => {
    expect(LAKE_TOPIC_TEMPLATES.map(t => t.title)).toEqual([
      'AI lab releases',
      'Research papers in your field',
      'Competitor news',
      'Start empty',
    ]);
  });

  it('gives competitor news empty lists and a query that must be edited', () => {
    const research = getLakeTopicTemplate('competitorNews')!.research!;
    expect(research.trustedDomains).toEqual([]);
    expect(research.reviewDomains).toEqual([]);
    expect(research.blockedDomains).toEqual([]);
    expect(topicQueryIssue(research.query)).toBeDefined();
  });

  it('gives Start empty no research', () => {
    expect(getLakeTopicTemplate('startEmpty')!.research).toBeNull();
  });

  it('lists bare hosts only, so the server normaliser has nothing to strip', () => {
    for (const { research } of LAKE_TOPIC_TEMPLATES) {
      for (const host of [
        ...(research?.trustedDomains ?? []),
        ...(research?.reviewDomains ?? []),
        ...(research?.blockedDomains ?? []),
      ]) {
        expect(host).toMatch(/^[a-z0-9.-]+\.[a-z]+$/);
      }
    }
  });
});

describe('topicQueryIssue', () => {
  it('refuses a blank query and an unedited placeholder, and accepts real words', () => {
    expect(topicQueryIssue('   ')).toBeDefined();
    expect(topicQueryIssue('New papers about <your field>')).toBeDefined();
    expect(topicQueryIssue('New papers about protein folding')).toBeUndefined();
  });
});

describe('topicUnlistedIssue', () => {
  it('refuses Skip with nothing on Always use or Ask me first', () => {
    expect(topicUnlistedIssue({ unlistedSources: 'drop', trustedDomains: [], reviewDomains: [] })).toBeDefined();
    expect(topicUnlistedIssue({ unlistedSources: 'drop', trustedDomains: ['arxiv.org'], reviewDomains: [] })).toBe(
      undefined
    );
    expect(topicUnlistedIssue({ unlistedSources: 'review', trustedDomains: [], reviewDomains: [] })).toBeUndefined();
  });
});

describe('topicSummaryLine', () => {
  it('names cadence, depth, the preset ceiling and the payer', () => {
    expect(topicSummaryLine({ cadence: 'daily', presetId: 'standard' })).toBe(
      'Daily, standard depth, up to $0.25 per run, paid by you.'
    );
    expect(topicSummaryLine({ cadence: 'weekly', presetId: 'quick' })).toBe(
      'Weekly, quick depth, up to $0.05 per run, paid by you.'
    );
  });
});

describe('topicFeedUrlIssue', () => {
  it('treats blank as not an error, rejects non-http addresses, accepts http and https', () => {
    expect(topicFeedUrlIssue('  ')).toBeUndefined();
    expect(topicFeedUrlIssue('ftp://example.com/feed')).toBeDefined();
    expect(topicFeedUrlIssue('example.com/feed')).toBeDefined();
    expect(topicFeedUrlIssue('http://example.com/feed')).toBeUndefined();
    expect(topicFeedUrlIssue(' https://example.com/feed.xml ')).toBeUndefined();
  });

  it('rejects an address that carries a username or password', () => {
    expect(topicFeedUrlIssue('https://user:pass@example.com/feed')).toMatch(/username or password/);
    expect(topicFeedUrlIssue('https://user@example.com/feed')).toMatch(/username or password/);
    expect(topicFeedUrlIssue('https://:pass@example.com/feed')).toMatch(/username or password/);
  });
});

describe('topicResearchInput', () => {
  it('carries the lists, query and schedule, and takes depth levers from the preset', () => {
    const research = getLakeTopicTemplate('researchPapers')!.research!;
    const input = topicResearchInput('Papers', {
      ...research,
      query: ' New papers on sleep ',
      autoAdmitTrusted: true,
      source: 'search',
      feedUrl: '',
    });
    expect(input).toMatchObject({
      name: 'Papers',
      source: 'search',
      query: 'New papers on sleep',
      trustedDomains: ['arxiv.org', 'openreview.net'],
      unlistedSources: 'review',
      autoAdmitTrusted: true,
      cadence: 'weekly',
      maxResults: 25,
      maxProposals: 10,
      costCeilingMicroUsd: 250_000,
      model: null,
    });
  });

  it('never sends auto-add with an empty Always use list', () => {
    const research = getLakeTopicTemplate('competitorNews')!.research!;
    const input = topicResearchInput('x', { ...research, autoAdmitTrusted: true, source: 'search', feedUrl: '' });
    expect(input.autoAdmitTrusted).toBe(false);
  });

  it('sends no feed address for a search source, even when one was typed', () => {
    const research = getLakeTopicTemplate('aiLabReleases')!.research!;
    const input = topicResearchInput('x', {
      ...research,
      autoAdmitTrusted: false,
      source: 'search',
      feedUrl: 'https://example.com/feed.xml',
    });
    expect(input.source).toBe('search');
    expect(input).not.toHaveProperty('feedUrl');
  });

  it('sends source feed with the trimmed feed address and keeps the topic query', () => {
    const research = getLakeTopicTemplate('aiLabReleases')!.research!;
    const input = topicResearchInput('x', {
      ...research,
      autoAdmitTrusted: false,
      source: 'feed',
      feedUrl: ' https://example.com/feed.xml ',
    });
    expect(input).toMatchObject({ source: 'feed', feedUrl: 'https://example.com/feed.xml', query: research.query });
  });
});
