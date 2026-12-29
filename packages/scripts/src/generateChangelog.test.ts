import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { buildFallbackTitle, extractPRNumber } from './generateChangelog';

describe('extractPRNumber', () => {
  it('reads the trailing (#N) suffix from a squash-merge subject', () => {
    expect(extractPRNumber('feat(memory): Mementos 2.0 - unified principal-scoped memory core (#442)')).toBe(442);
  });

  it('reads a plain squash suffix even with no scope', () => {
    expect(extractPRNumber('fix: resolve spinner (#663)')).toBe(663);
  });

  it('reads the merge-commit form', () => {
    expect(extractPRNumber('Merge pull request #741 from Bike4Mind/ci/e2e-plumbing-extraction')).toBe(741);
  });

  it('takes the TRAILING (#N) and ignores an inner (epic #N)', () => {
    expect(extractPRNumber('feat(agents): per-embed-key spend cap with pre-flight enforcement (epic #41) (#727)')).toBe(
      727
    );
  });

  it('ignores issue / epic / prose references in the body', () => {
    const message = [
      'feat(memory): Mementos 2.0 (#442)',
      '',
      'the OFF-topic "favorite color is green" ranked #1',
      '(activation .238) while the on-topic belief ranked #3, "favorite color" down at #4.',
      'Closes #627',
      'Issue #471 covers the file corpus.',
    ].join('\n');
    expect(extractPRNumber(message)).toBe(442);
  });

  it('ignores mid-subject epic/issue references when there is no trailing PR suffix', () => {
    expect(extractPRNumber('feat(agents): embed endpoint (epic #41 - Phase B.1)')).toBeNull();
  });

  it('does not treat a bare "Closes #N" body line as a PR', () => {
    expect(extractPRNumber('fix(client): register auth interceptors\n\nCloses #627')).toBeNull();
  });

  it('returns null for a direct commit with no PR reference', () => {
    expect(extractPRNumber('hotfix: bump timeout')).toBeNull();
  });
});

describe('buildFallbackTitle', () => {
  it('uses the single change as the title, capitalized', () => {
    expect(
      buildFallbackTitle([{ type: 'features', items: ['add settlement view to admin usage-margin endpoint'] }])
    ).toBe('Add settlement view to admin usage-margin endpoint');
  });

  it('summarizes multiple changes across sections by count', () => {
    expect(
      buildFallbackTitle([
        { type: 'features', items: ['a', 'b', 'c'] },
        { type: 'fixes', items: ['x', 'y'] },
      ])
    ).toBe('3 features and 2 fixes');
  });

  it('uses singular nouns for single-item sections in a multi-section summary', () => {
    expect(
      buildFallbackTitle([
        { type: 'features', items: ['a'] },
        { type: 'fixes', items: ['x'] },
      ])
    ).toBe('1 feature and 1 fix');
  });

  it('oxford-joins three or more sections', () => {
    expect(
      buildFallbackTitle([
        { type: 'features', items: ['a', 'b'] },
        { type: 'fixes', items: ['x'] },
        { type: 'performance', items: ['p', 'q'] },
      ])
    ).toBe('2 features, 1 fix, and 2 performance improvements');
  });

  it('ignores empty sections when counting', () => {
    expect(
      buildFallbackTitle([
        { type: 'features', items: [] },
        { type: 'fixes', items: ['only one'] },
      ])
    ).toBe('Only one');
  });

  it('degrades to a generic title only when nothing is categorized', () => {
    expect(buildFallbackTitle([])).toBe('Production Release');
    expect(buildFallbackTitle([{ type: 'internal', items: [] }])).toBe('Production Release');
  });
});

describe('generateChangelog', () => {
  const meta = { prNumber: null, deployNumber: 1 };
  const validResponse = JSON.stringify({ title: 'T', sections: [], briefSummary: ['b'] });
  const commit = (sha: string, message: string) => ({ sha, message, author: 'dev', date: '2026-01-01T00:00:00Z' });

  type StreamCallback = (chunks: string[], info?: { stopReason?: string }) => Promise<void>;
  type Messages = Array<{ content: string }>;
  const complete = vi.fn<(model: string, messages: Messages, options: unknown, cb: StreamCallback) => Promise<void>>();
  const getPRWithCommits = vi.fn();

  const sentPrompt = () => complete.mock.calls[0][1][0].content;

  async function run(commits: ReturnType<typeof commit>[]) {
    const { generateChangelog } = await import('./generateChangelog');
    return generateChangelog(commits, meta);
  }

  beforeEach(() => {
    vi.resetModules();
    complete.mockReset().mockImplementation(async (_model, _messages, _options, cb) => cb([validResponse]));
    getPRWithCommits.mockReset().mockResolvedValue(null);
    vi.doMock('@bike4mind/llm-adapters', () => ({
      AnthropicBedrockBackend: class {
        complete = complete;
      },
    }));
    vi.doMock('./utils/githubApi', () => ({ getPRWithCommits }));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.doUnmock('@bike4mind/llm-adapters');
    vi.doUnmock('./utils/githubApi');
  });

  it('reports the backend error and emits a warning annotation when the call throws', async () => {
    complete.mockRejectedValue(new Error('AccessDeniedException'));

    const result = await run([commit('a', 'feat(x): add thing')]);

    expect(result.aiFallbackReason).toContain('AccessDeniedException');
    expect(console.log).toHaveBeenCalledWith(expect.stringMatching(/^::warning::.*AccessDeniedException/));
  });

  it('reports the output limit, not a JSON error, when the response is cut off', async () => {
    complete.mockImplementation(async (_model, _messages, _options, cb) => {
      await cb(['{"title":"T","sections":[{"type":"features","items":["Added']);
      await cb([], { stopReason: 'max_tokens' });
    });

    const result = await run([commit('a', 'feat(x): add thing')]);

    expect(result.aiFallbackReason).toMatch(/cut off at the \d+-token output limit/);
    expect(result.sections).toEqual([{ type: 'features', items: ['add thing'] }]);
  });

  it('reports no fallback when the AI response is valid', async () => {
    expect((await run([commit('a', 'feat(x): add thing')])).aiFallbackReason).toBeNull();
  });

  it('groups squash-merged commits by the PR number in their subject, without reading GitHub', async () => {
    await run([commit('a', 'feat(x): add thing (#12)'), commit('b', 'fix(y): repair it (#34)')]);

    expect(getPRWithCommits).not.toHaveBeenCalled();
    expect(sentPrompt()).toContain('PR #34: fix(y): repair it\n\nPR #12: feat(x): add thing\n');
    expect(sentPrompt()).not.toContain('Standalone commits');
  });

  it('reads only the PRs that landed as merge commits, and groups their commits', async () => {
    getPRWithCommits.mockResolvedValue({ title: 'feat: budget', commitShas: ['b', 'c'] });

    await run([
      commit('a', 'feat(x): add thing (#12)'),
      commit('b', 'feat: count calls'),
      commit('c', 'feat: cap calls'),
      commit('d', 'Merge pull request #56 from acme/feat/budget'),
      commit('e', 'hotfix: bump timeout'),
    ]);

    expect(getPRWithCommits.mock.calls).toEqual([[56]]);
    expect(sentPrompt()).toContain(
      'PR #56: feat: budget\n  Commits (2):\n    - feat: count calls\n    - feat: cap calls\n'
    );
    expect(sentPrompt()).toMatch(/Standalone commits \(1\):\n {2}- hotfix: bump timeout/);
  });
});
