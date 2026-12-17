import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Logger } from '@bike4mind/observability';

const createFirecrawlApp = vi.fn();
vi.mock('../webfetch/firecrawlApp', () => ({
  createFirecrawlApp: (...a: unknown[]) => createFirecrawlApp(...a),
}));

const resolveWebSearchProviders = vi.fn();
// The real searchWithHedge runs, so the failover tests exercise the same hedge chat uses.
vi.mock('../websearch', async importOriginal => ({
  ...(await importOriginal<typeof import('../websearch')>()),
  resolveWebSearchProviders: (...a: unknown[]) => resolveWebSearchProviders(...a),
}));

const plainFetchScrape = vi.fn(async () => ({ markdown: 'plain content' }));
vi.mock('../webfetch/plainFetch', () => ({
  plainFetchScrape: (...a: unknown[]) => plainFetchScrape(...a),
  isPdfUrl: (url: string) => url.toLowerCase().endsWith('.pdf'),
}));

// getFirecrawlConfig runs for real but reads only context.db (mocked to return no settings);
// createFirecrawlApp is mocked, so its result is what actually decides the Firecrawl branch.

import { performDeepResearch } from './index';
import type { ToolContext } from '../../base/types';
import { meterCompletionBackend } from '../../../../billing/completionMeter';
import type { ModelInfo } from '@bike4mind/common';

const ANALYSIS_STOP = JSON.stringify({
  analysis: { summary: 'done', gaps: [], nextSteps: [], shouldContinue: false },
});

// Planner output that keeps the research loop fed: a gap, shouldContinue, and a follow-up query.
// Needed to prove the loop is stopped by cancellation rather than by simply running dry.
const ANALYSIS_CONTINUE = JSON.stringify({
  analysis: {
    summary: 'more to do',
    gaps: ['gap'],
    nextSteps: ['next'],
    shouldContinue: true,
    nextSearchTopic: 'follow-up query',
  },
});

function makeContext(getAbortSignal?: () => AbortSignal | undefined) {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), log: vi.fn() };
  return {
    getAbortSignal,
    userId: 'user-1',
    user: { organizationId: undefined },
    logger,
    db: { adminSettings: { findBySettingName: vi.fn(async () => null) } },
    llm: {
      complete: vi.fn(
        async (_model: string, _msgs: unknown, _opts: unknown, cb: (c: string[], i?: unknown) => void) => {
          await cb([ANALYSIS_STOP], undefined);
        }
      ),
    },
    statusUpdate: vi.fn(),
    onFinish: vi.fn(),
  } as unknown as ToolContext;
}

const firecrawlApp = () => ({
  search: vi.fn(async () => ({ data: [{ url: 'https://fc.example/1', title: 'FC', description: 'd' }] })),
  scrapeUrl: vi.fn(async () => ({ markdown: 'firecrawl content', metadata: { statusCode: 200 } })),
});

const searchProvider = () => ({
  name: 'searxng' as const,
  search: vi.fn(async () => [{ url: 'https://sx.example/1', title: 'SX', snippet: 's' }]),
});

beforeEach(() => {
  createFirecrawlApp.mockReset();
  resolveWebSearchProviders.mockReset();
  plainFetchScrape.mockClear();
});

describe('performDeepResearch discovery precedence', () => {
  it('reserves and settles analysis through the supplied backend when replacement keys are omitted', async () => {
    createFirecrawlApp.mockReturnValue(firecrawlApp());
    resolveWebSearchProviders.mockResolvedValue([null, null]);
    const context = makeContext();
    const backend = context.llm;
    const settle = vi.fn(async () => 1);
    const reserve = vi.fn(async () => ({ settle, refund: vi.fn(async () => undefined) }));
    const modelInfo = { id: 'metered-operations-model', backend: 'openai' } as ModelInfo;
    context.llm = meterCompletionBackend(backend, reserve, modelInfo);

    const result = await performDeepResearch(
      context,
      { topic: 'marine biology' },
      { model: modelInfo.id, maxDepth: 1, duration: 1 }
    );

    expect(result.success).toBe(true);
    expect(reserve).toHaveBeenCalled();
    expect(reserve).toHaveBeenCalledBefore(backend.complete);
    expect(settle).toHaveBeenCalledTimes(vi.mocked(backend.complete).mock.calls.length);
    expect(backend.complete).toHaveBeenCalledWith(
      modelInfo.id,
      expect.anything(),
      expect.anything(),
      expect.any(Function)
    );
  });

  it('uses Firecrawl for discovery when both Firecrawl and a provider are configured', async () => {
    const app = firecrawlApp();
    const provider = searchProvider();
    const backup = searchProvider();
    createFirecrawlApp.mockReturnValue(app);
    resolveWebSearchProviders.mockResolvedValue([provider, backup]);

    const result = await performDeepResearch(makeContext(), { topic: 'marine biology' }, { maxDepth: 1, duration: 1 });

    expect(result.success).toBe(true);
    expect(app.search).toHaveBeenCalled();
    expect(provider.search).not.toHaveBeenCalled(); // hosted stays byte-identical: no SerpAPI/SearXNG burn
    expect(backup.search).not.toHaveBeenCalled();
  });

  it('extracts each page through Firecrawl with the v2 render wait', async () => {
    const app = firecrawlApp();
    createFirecrawlApp.mockReturnValue(app);
    resolveWebSearchProviders.mockResolvedValue([searchProvider()]);

    await performDeepResearch(makeContext(), { topic: 'marine biology' }, { maxDepth: 1, duration: 1 });

    expect(app.scrapeUrl).toHaveBeenCalledWith('https://fc.example/1', {
      formats: ['markdown'],
      waitFor: 1000,
      timeout: 60_000,
    });
  });

  it('fails over to the backup provider when the lead fails and Firecrawl is absent', async () => {
    const lead = {
      name: 'serpapi' as const,
      search: vi.fn(async () => {
        throw new Error('SerpAPI did not respond within 10s');
      }),
    };
    const backup = {
      name: 'searxng' as const,
      search: vi.fn(async () => [{ url: 'https://backup.example', title: 'Backup', snippet: 's' }]),
    };
    createFirecrawlApp.mockReturnValue(null);
    resolveWebSearchProviders.mockResolvedValue([lead, backup]);

    const result = await performDeepResearch(makeContext(), { topic: 'marine biology' }, { maxDepth: 1, duration: 1 });

    expect(result.success).toBe(true);
    expect(backup.search).toHaveBeenCalled();
    expect(plainFetchScrape).toHaveBeenCalledWith('https://backup.example');
  });

  it('logs a search error and still finishes when both providers fail and Firecrawl is absent', async () => {
    const failing = (name: 'serpapi' | 'searxng') => ({
      name,
      search: vi.fn(async () => {
        throw new Error(`${name} is down`);
      }),
    });
    const lead = failing('serpapi');
    const backup = failing('searxng');
    createFirecrawlApp.mockReturnValue(null);
    resolveWebSearchProviders.mockResolvedValue([lead, backup]);
    const context = makeContext();

    const result = await performDeepResearch(context, { topic: 'marine biology' }, { maxDepth: 1, duration: 1 });

    expect(result.success).toBe(true);
    expect(lead.search).toHaveBeenCalled();
    expect(backup.search).toHaveBeenCalled();
    const [{ deepResearchState }] = vi.mocked(context.statusUpdate).mock.lastCall as unknown as [
      { deepResearchState: { activities: { type: string; status: string; message: string }[] } },
    ];
    expect(deepResearchState.activities).toContainEqual(
      expect.objectContaining({ type: 'search', status: 'error', message: expect.stringMatching(/both providers/) })
    );
  });

  it('raises an error-level log when a search fails, since the caller would otherwise void it', async () => {
    const failing = (name: 'serpapi' | 'searxng') => ({
      name,
      search: vi.fn(async () => {
        throw new Error(`${name} is down`);
      }),
    });
    createFirecrawlApp.mockReturnValue(null);
    resolveWebSearchProviders.mockResolvedValue([failing('serpapi'), failing('searxng')]);
    const errorSpy = vi.spyOn(Logger.globalInstance, 'error').mockImplementation(() => undefined);

    try {
      await performDeepResearch(makeContext(), { topic: 'marine biology' }, { maxDepth: 1, duration: 1 });

      expect(errorSpy).toHaveBeenCalledWith(
        'Deep Research: search failed',
        expect.objectContaining({ searcher: 'serpapi' })
      );
    } finally {
      errorSpy.mockRestore();
    }
  });

  describe('failure log levels (visible at the production minLevel of info)', () => {
    it('warns when no provider or Firecrawl is configured', async () => {
      createFirecrawlApp.mockReturnValue(null);
      resolveWebSearchProviders.mockResolvedValue([null, null]);
      const warnSpy = vi.spyOn(Logger.globalInstance, 'warn').mockImplementation(() => undefined);
      try {
        await performDeepResearch(makeContext(), { topic: 'marine biology' }, { maxDepth: 1, duration: 1 });
        expect(warnSpy).toHaveBeenCalledWith(expect.stringMatching(/no web-search provider/));
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('warns with the url and error when content extraction fails', async () => {
      const app = firecrawlApp();
      const boom = new Error('scrape timeout');
      app.scrapeUrl.mockRejectedValue(boom);
      createFirecrawlApp.mockReturnValue(app);
      resolveWebSearchProviders.mockResolvedValue([null, null]);
      const warnSpy = vi.spyOn(Logger.globalInstance, 'warn').mockImplementation(() => undefined);
      try {
        await performDeepResearch(makeContext(), { topic: 'marine biology' }, { maxDepth: 1, duration: 1 });
        expect(warnSpy).toHaveBeenCalledWith('Deep Research: failed to extract content', {
          url: 'https://fc.example/1',
          error: boom,
        });
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('errors with the depth and error when an iteration fails', async () => {
      createFirecrawlApp.mockReturnValue(null);
      resolveWebSearchProviders.mockResolvedValue([searchProvider(), null]);
      const boom = new Error('finish hook failed');
      const context = makeContext();
      vi.mocked(context.onFinish as NonNullable<typeof context.onFinish>).mockRejectedValue(boom);
      const errorSpy = vi.spyOn(Logger.globalInstance, 'error').mockImplementation(() => undefined);
      try {
        await performDeepResearch(context, { topic: 'marine biology' }, { maxDepth: 1, duration: 1 });
        expect(errorSpy).toHaveBeenCalledWith('Deep Research: iteration failed', {
          depth: expect.any(Number),
          error: boom,
        });
      } finally {
        errorSpy.mockRestore();
      }
    });
  });

  it('uses the web-search provider for discovery when Firecrawl is absent', async () => {
    const provider = searchProvider();
    createFirecrawlApp.mockReturnValue(null);
    resolveWebSearchProviders.mockResolvedValue([provider, null]);

    const result = await performDeepResearch(makeContext(), { topic: 'marine biology' }, { maxDepth: 1, duration: 1 });

    expect(result.success).toBe(true);
    expect(provider.search).toHaveBeenCalledWith(expect.any(String), 3, undefined);
    // Extraction falls back to the keyless plain-fetch reader when Firecrawl is absent.
    expect(plainFetchScrape).toHaveBeenCalled();
  });

  it('skips PDF URLs in keyless extraction instead of feeding a "cannot extract" notice to the planner', async () => {
    const provider = {
      name: 'searxng' as const,
      search: vi.fn(async () => [{ url: 'https://sx.example/paper.pdf', title: 'PDF', snippet: 's' }]),
    };
    createFirecrawlApp.mockReturnValue(null);
    resolveWebSearchProviders.mockResolvedValue([provider, null]);

    const result = await performDeepResearch(makeContext(), { topic: 'marine biology' }, { maxDepth: 1, duration: 1 });

    expect(result.success).toBe(true);
    expect(provider.search).toHaveBeenCalled();
    expect(plainFetchScrape).not.toHaveBeenCalled(); // keyless reader cannot parse PDFs
  });

  it('fails when neither a provider nor Firecrawl is configured', async () => {
    createFirecrawlApp.mockReturnValue(null);
    resolveWebSearchProviders.mockResolvedValue([null, null]);

    const result = await performDeepResearch(makeContext(), { topic: 'marine biology' }, { maxDepth: 1, duration: 1 });

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/web search provider|Firecrawl/i);
  });
});

/**
 * Cancellation has to end the research LOOP, not just the in-flight analysis sub-call.
 * Every phase of an iteration (searcher calls, content extraction, analysis) is separately
 * billable and each one's catch swallows its own error, so a run that only threaded the signal
 * into llm.complete would keep searching to maxDepth after Stop - each analysis aborting
 * instantly while the web searches around it still burned real quota.
 */
describe('performDeepResearch honors the turn abort signal', () => {
  it('does no search work at all when the turn is already aborted', async () => {
    const provider = searchProvider();
    createFirecrawlApp.mockReturnValue(null);
    resolveWebSearchProviders.mockResolvedValue([provider, null]);

    const controller = new AbortController();
    controller.abort();

    const result = await performDeepResearch(
      makeContext(() => controller.signal),
      { topic: 'marine biology' },
      { maxDepth: 3, duration: 1 }
    );

    expect(result.success).toBe(true);
    expect(provider.search).not.toHaveBeenCalled();
  });

  it('clamps a requested depth past DEEP_RESEARCH_MAX_DEPTH', async () => {
    createFirecrawlApp.mockReturnValue(null);
    resolveWebSearchProviders.mockResolvedValue([searchProvider(), null]);
    const controller = new AbortController();
    controller.abort();

    const result = await performDeepResearch(
      makeContext(() => controller.signal),
      { topic: 'marine biology' },
      { maxDepth: 1000, duration: 1000 }
    );

    // totalSteps is three per depth level.
    expect(result.data.totalSteps).toBe(30);
  });

  it('stops after the in-flight iteration instead of running to maxDepth', async () => {
    const controller = new AbortController();
    // Stop pressed while the first iteration's search is in flight.
    const provider = {
      name: 'searxng' as const,
      search: vi.fn(async () => {
        controller.abort();
        return [{ url: 'https://sx.example/1', title: 'SX', snippet: 's' }];
      }),
    };
    createFirecrawlApp.mockReturnValue(null);
    resolveWebSearchProviders.mockResolvedValue([provider, null]);

    const context = makeContext(() => controller.signal);
    // The planner must keep feeding the loop work, or it would run out of queries after the
    // first iteration and this would pass with no abort handling at all.
    (context.llm.complete as unknown as ReturnType<typeof vi.fn>).mockImplementation(
      async (_model: string, _msgs: unknown, _opts: unknown, cb: (c: string[], i?: unknown) => void) => {
        await cb([ANALYSIS_CONTINUE], undefined);
      }
    );

    await performDeepResearch(context, { topic: 'marine biology' }, { maxDepth: 5, duration: 1 });

    expect(provider.search).toHaveBeenCalledTimes(1);
  });

  it('passes the signal into its own analysis sub-call', async () => {
    const provider = searchProvider();
    createFirecrawlApp.mockReturnValue(null);
    resolveWebSearchProviders.mockResolvedValue([provider, null]);

    const controller = new AbortController();
    const context = makeContext(() => controller.signal);

    await performDeepResearch(context, { topic: 'marine biology' }, { maxDepth: 1, duration: 1 });

    const complete = context.llm.complete as unknown as ReturnType<typeof vi.fn>;
    expect(complete).toHaveBeenCalled();
    for (const call of complete.mock.calls) {
      expect((call[2] as { abortSignal?: AbortSignal }).abortSignal).toBe(controller.signal);
    }
  });
});
