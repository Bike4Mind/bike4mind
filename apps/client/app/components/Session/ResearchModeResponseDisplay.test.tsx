import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import type { IChatHistoryItem } from '@bike4mind/common';
import { getThemeConfig } from '@client/app/utils/themes';
import PromptReplies from './PromptReplies';
import ResearchModeResponseDisplay from './ResearchModeResponseDisplay';
import {
  createScrollGroup,
  formatTokens,
  gridColumnCount,
  resolveResultNames,
  resultStatus,
  type ResearchModeResult,
} from './researchModeResults';
import type { ResearchModeConfiguration } from '../../types/ResearchMode';

const { copyMock, toastSuccess } = vi.hoisted(() => ({ copyMock: vi.fn(), toastSuccess: vi.fn() }));

vi.mock('@client/app/hooks/useCopyToClipboard', () => ({
  useCopyToClipboard: () => ({ copied: false, handleCopyToClipboard: copyMock }),
}));
vi.mock('sonner', () => ({ toast: { success: toastSuccess, error: vi.fn() } }));
vi.mock('@client/app/contexts/ApiContext', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  api: { post: vi.fn(), get: vi.fn() },
}));
vi.mock('@client/app/contexts/SessionsContext', () => ({
  useSessions: () => ({ currentSessionId: 'session-1', currentSession: null, setCurrentSession: vi.fn() }),
  useWorkBenchFiles: () => [],
  useWorkBenchActions: () => ({ setWorkBenchFiles: vi.fn() }),
}));
vi.mock('@client/app/contexts/UserSettingsContext', () => ({ useUserSettings: () => ({ settings: {} }) }));
vi.mock('@client/app/hooks/useFeatureEnabled', () => ({
  useFeatureEnabled: () => ({ isFeatureEnabled: () => false }),
}));
vi.mock('@client/app/hooks/useMessageEditMode', () => {
  const state = { editingMessageId: undefined, editTarget: undefined, clearEdit: vi.fn() };
  return { useMessageEditMode: (selector: (s: typeof state) => unknown) => selector(state) };
});
// Stand-ins for the per-turn extras a comparison card must leave out, so their absence is observable.
vi.mock('./ReplyAccessories', () => ({ default: () => <div data-testid="reply-accessories-stub" /> }));
vi.mock('./EnableWebSearchAction', () => ({ default: () => <div data-testid="enable-web-search-stub" /> }));

const appTheme = extendTheme({ ...getThemeConfig() });

const quest = {
  id: 'quest-1',
  sessionId: 'session-1',
  type: 'message',
  timestamp: new Date('2026-01-01T00:00:00Z'),
  prompt: 'Compare the options',
} as IChatHistoryItem;

const DISPLAY_NAMES: Record<string, string> = {
  'claude-opus-5-5': 'Opus 5.5',
  'gemini-neon': 'Gemini Neon',
  'sol-6-2': 'Sol 6.2',
  'grok-x': 'grok',
};
const getModelDisplayName = (id: string) => DISPLAY_NAMES[id] ?? id;

const TABLE = '| Option | Score |\n| --- | --- |\n| Alpha | 1 |\n| Beta | 2 |';

const result = (id: string, over: Partial<ResearchModeResult> = {}): ResearchModeResult => ({
  configurationId: id,
  success: true,
  response: `Answer from ${id}`,
  completionInfo: { inputTokens: 10, outputTokens: 1200 },
  ...over,
});

const config = (id: string, model: string, over: Partial<ResearchModeConfiguration> = {}): ResearchModeConfiguration =>
  ({ id, enabled: true, model, parameters: {}, ...over }) as ResearchModeConfiguration;

const FOUR_RESULTS = [
  result('cfg-a', { model: 'claude-opus-5-5', response: `## Summary\n\n${TABLE}` }),
  result('cfg-b', { model: 'gemini-neon', label: 'Careful' }),
  result('cfg-c', { model: 'sol-6-2', success: false, response: undefined, error: 'Timeout after 120 seconds' }),
  result('cfg-d', { model: 'grok-x', completionInfo: undefined }),
];

type DisplayProps = React.ComponentProps<typeof ResearchModeResponseDisplay>;

const Providers: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <QueryClientProvider client={new QueryClient()}>
    <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
  </QueryClientProvider>
);

function renderDisplay(props: Partial<DisplayProps> = {}, { inPane = false } = {}) {
  const element = (overrides: Partial<DisplayProps> = {}) => {
    const display = (
      <ResearchModeResponseDisplay
        quest={quest}
        configurations={[]}
        results={FOUR_RESULTS}
        getModelDisplayName={getModelDisplayName}
        {...props}
        {...overrides}
      />
    );
    return <Providers>{inPane ? <div data-chat-pane="">{display}</div> : display}</Providers>;
  };
  const view = render(element());
  return { ...view, rerenderWith: (overrides: Partial<DisplayProps>) => view.rerender(element(overrides)) };
}

const tabTitles = () =>
  screen
    .getAllByTestId('research-results-tab')
    .map(tab => within(tab).getByTestId('research-result-title').textContent);
const counter = () => screen.getByTestId('research-results-counter').textContent;
const activeCard = () => within(screen.getByTestId('research-results-focus')).getByTestId('research-result-card');
const block = () => screen.getByTestId('research-results-block');
const modal = () => screen.getByTestId('research-compare-modal');

function rect(left: number, width: number): DOMRect {
  return { x: left, y: 0, left, top: 0, width, height: 400, right: left + width, bottom: 400, toJSON: () => ({}) };
}

/**
 * jsdom lays nothing out, so give the block's column and the chat pane their widths. Stubbed on
 * HTMLElement, where a file sharing this worker may have left its own copy shadowing Element's.
 */
function stubLayout(columnWidth: number, paneWidth = 0) {
  const columnLeft = paneWidth ? (paneWidth - columnWidth) / 2 : 0;
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    if (this.getAttribute('data-testid') === 'research-results') return rect(columnLeft, columnWidth);
    if (this.hasAttribute('data-chat-pane')) return rect(0, paneWidth);
    return rect(0, 0);
  });
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: Element) {
    return this.hasAttribute('data-chat-pane') ? paneWidth : 0;
  });
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => {
    resolve = r;
  });
  return { promise, resolve };
}

beforeEach(() => {
  copyMock.mockClear();
  toastSuccess.mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('resolveResultNames', () => {
  const names = (results: ResearchModeResult[], configurations: ResearchModeConfiguration[] = []) =>
    resolveResultNames(results, configurations, getModelDisplayName).map(({ title, detail, name }) => ({
      title,
      detail,
      name,
    }));

  it("leads with the result's model display name and keeps a distinct label as detail", () => {
    expect(names([result('a', { model: 'gemini-neon', label: 'Careful' })])).toEqual([
      { title: 'Gemini Neon', detail: 'Careful', name: 'Gemini Neon (Careful)' },
    ]);
  });

  it.each(['Gemini Neon', 'gemini neon', 'gemini-neon', ' GEMINI-NEON '])(
    'drops a label that only repeats the model: %j',
    label => {
      expect(names([result('a', { model: 'gemini-neon', label })])).toEqual([
        { title: 'Gemini Neon', detail: undefined, name: 'Gemini Neon' },
      ]);
    }
  );

  it("prefers the result's own model and label over the client's current configuration", () => {
    expect(
      names([result('a', { model: 'sol-6-2', label: 'Stored' })], [config('a', 'grok-x', { label: 'Current' })])
    ).toEqual([{ title: 'Sol 6.2', detail: 'Stored', name: 'Sol 6.2 (Stored)' }]);
  });

  it('falls back to the matching configuration for a result saved without model or label', () => {
    expect(names([result('a')], [config('a', 'grok-x', { label: 'Fast' })])).toEqual([
      { title: 'grok', detail: 'Fast', name: 'grok (Fast)' },
    ]);
  });

  it('uses the raw model id when the catalog has no display name', () => {
    expect(names([result('a', { model: 'unlisted-model' })])[0].title).toBe('unlisted-model');
  });

  it('names a result with no known model by its position and never invents one', () => {
    const resolved = names([result('a'), result('research-1234', { label: 'Config research' })]);
    expect(resolved).toEqual([
      { title: 'Model 1', detail: undefined, name: 'Model 1' },
      { title: 'Model 2', detail: 'Config research', name: 'Model 2 (Config research)' },
    ]);
    expect(JSON.stringify(resolved)).not.toContain('gpt-4');
  });

  it('tells duplicate models apart by the parameter that differs', () => {
    const resolved = names(
      [result('a', { model: 'gemini-neon' }), result('b', { model: 'gemini-neon' })],
      [
        config('a', 'gemini-neon', { parameters: { temperature: 0.2, maxTokens: 1000 } }),
        config('b', 'gemini-neon', { parameters: { temperature: 0.9, maxTokens: 1000 } }),
      ]
    );
    expect(resolved.map(r => r.name)).toEqual(['Gemini Neon (T: 0.2)', 'Gemini Neon (T: 0.9)']);
  });

  it('numbers duplicate models when no parameter tells them apart', () => {
    const resolved = names([
      result('a', { model: 'gemini-neon' }),
      result('b', { model: 'sol-6-2' }),
      result('c', { model: 'gemini-neon' }),
    ]);
    expect(resolved.map(r => r.name)).toEqual(['Gemini Neon (#1)', 'Sol 6.2', 'Gemini Neon (#2)']);
  });

  it('numbers duplicates that share a label too, and leaves differently labeled ones alone', () => {
    expect(
      names([
        result('a', { model: 'gemini-neon', label: 'Careful' }),
        result('b', { model: 'gemini-neon', label: 'Careful' }),
        result('c', { model: 'gemini-neon', label: 'Bold' }),
      ]).map(r => r.name)
    ).toEqual(['Gemini Neon (Careful, #1)', 'Gemini Neon (Careful, #2)', 'Gemini Neon (Bold)']);
  });

  it('tells apart two model ids that share a display name', () => {
    const twins = (id: string) => (id.startsWith('opus') ? 'Opus 5.5' : id);
    const resolved = resolveResultNames(
      [result('a', { model: 'opus-direct' }), result('b', { model: 'opus-bedrock' })],
      [],
      twins
    );
    expect(resolved.map(r => r.name)).toEqual(['Opus 5.5 (#1)', 'Opus 5.5 (#2)']);
  });
});

describe('gridColumnCount', () => {
  it.each([
    [1, 2560, 1],
    [2, 1000, 2],
    [2, 800, 1],
    [3, 1400, 3],
    [3, 1200, 1],
    [4, 1800, 4],
    [4, 1700, 2],
    [4, 910, 2],
    [4, 800, 1],
    [4, 0, 1],
    [4, Number.NaN, 1],
  ])('%i results at %ipx -> %i columns', (count, width, columns) => {
    expect(gridColumnCount(count, width)).toBe(columns);
  });
});

describe('formatTokens and resultStatus', () => {
  it.each([undefined, Number.NaN, Number.POSITIVE_INFINITY, -1])('omits a missing or invalid count: %s', value => {
    expect(formatTokens(value)).toBeUndefined();
  });

  it('formats a count', () => {
    expect(formatTokens(1234.4)).toBe('1,234 tokens');
  });

  it('reports a finished result as done or stopped, and only a missing one as running', () => {
    expect(resultStatus(result('a'))).toBe('done');
    expect(resultStatus(result('a', { success: false }))).toBe('stopped');
    expect(resultStatus(undefined)).toBe('running');
  });
});

describe('createScrollGroup', () => {
  const pane = () => {
    const node = document.createElement('div');
    node.scrollTop = 0;
    return node;
  };

  it('scrolls every other attached pane with the one the reader scrolled', () => {
    const group = createScrollGroup();
    const [a, b, c] = [pane(), pane(), pane()];
    group.attach('a', a);
    group.attach('b', b);
    group.attach('c', c);
    a.scrollTop = 120;
    group.scrolled('a', a, true);
    expect([b.scrollTop, c.scrollTop]).toEqual([120, 120]);
  });

  it('stops driving a pane once it is detached', () => {
    const group = createScrollGroup();
    const [a, b] = [pane(), pane()];
    group.attach('a', a);
    group.attach('b', b);
    group.attach('b', null);
    a.scrollTop = 80;
    group.scrolled('a', a, true);
    expect(b.scrollTop).toBe(0);
  });

  it('leaves the others alone while sync is off, and keeps separate groups apart', () => {
    const inline = createScrollGroup();
    const fullScreen = createScrollGroup();
    const [a, b, other] = [pane(), pane(), pane()];
    inline.attach('a', a);
    inline.attach('b', b);
    fullScreen.attach('a', other);
    a.scrollTop = 50;
    inline.scrolled('a', a, false);
    expect(b.scrollTop).toBe(0);
    inline.scrolled('a', a, true);
    expect(b.scrollTop).toBe(50);
    expect(other.scrollTop).toBe(0);
  });

  it('ignores the echo of a scroll it applied', () => {
    const group = createScrollGroup();
    const [a, b] = [pane(), pane()];
    group.attach('a', a);
    group.attach('b', b);
    a.scrollTop = 40;
    group.scrolled('a', a, true);
    a.scrollTop = 90;
    group.scrolled('b', b, true);
    expect(a.scrollTop).toBe(90);
  });
});

describe('ResearchModeResponseDisplay', () => {
  describe('naming', () => {
    it('names each tab by its model, with a distinct label as a secondary line', () => {
      renderDisplay();
      expect(tabTitles()).toEqual(['Opus 5.5', 'Gemini Neon', 'Sol 6.2', 'grok']);
      const details = screen
        .getAllByTestId('research-results-tab')
        .map(tab => within(tab).queryByTestId('research-result-detail')?.textContent);
      expect(details).toEqual([undefined, 'Careful', undefined, undefined]);
      expect(document.body.textContent).not.toMatch(/gpt-4|Config research/);
    });

    it("falls back to the client's configuration, then to the position, for old results", () => {
      renderDisplay({
        results: [result('research-aaaa1111'), result('research-bbbb2222')],
        configurations: [config('research-aaaa1111', 'sol-6-2', { label: 'Sol 6.2' })],
      });
      expect(tabTitles()).toEqual(['Sol 6.2', 'Model 2']);
      expect(document.body.textContent).not.toMatch(/gpt-4|Config research/);
    });

    it('keeps tabs for the same model apart', () => {
      renderDisplay({
        results: [result('a', { model: 'gemini-neon' }), result('b', { model: 'gemini-neon' })],
        configurations: [
          config('a', 'gemini-neon', { parameters: { temperature: 0.2 } }),
          config('b', 'gemini-neon', { parameters: { temperature: 0.9 } }),
        ],
      });
      const details = screen
        .getAllByTestId('research-results-tab')
        .map(tab => within(tab).getByTestId('research-result-detail').textContent);
      expect(details).toEqual(['T: 0.2', 'T: 0.9']);
    });

    it('shows the raw model id chip only when it adds something to the title', () => {
      renderDisplay({ results: [result('a', { model: 'claude-opus-5-5' }), result('b', { model: 'unlisted' })] });
      expect(within(activeCard()).getByTestId('research-result-model-chip')).toHaveTextContent('claude-opus-5-5');
      fireEvent.click(screen.getByTestId('research-results-next-btn'));
      expect(within(activeCard()).queryByTestId('research-result-model-chip')).toBeNull();
    });

    it('uses the same names for Copy All', () => {
      renderDisplay();
      fireEvent.click(screen.getByTestId('research-results-copy-all-btn'));
      const copied = copyMock.mock.calls[0][0] as string;
      expect(copied).toContain('## Opus 5.5\n\n## Summary');
      expect(copied).toContain('## Gemini Neon (Careful)\n\nAnswer from cfg-b');
      expect(copied).toContain('## Sol 6.2\n\nError: Timeout after 120 seconds');
      expect(copied).toContain('## grok\n\nAnswer from cfg-d');
      expect(copied).not.toContain('gpt-4');
    });

    it('uses the same names for Export, and exports only the configurations behind these results', async () => {
      const blobs: Blob[] = [];
      const original = { createObjectURL: URL.createObjectURL, revokeObjectURL: URL.revokeObjectURL };
      Object.assign(URL, {
        createObjectURL: (blob: Blob) => {
          blobs.push(blob);
          return 'blob:research';
        },
        revokeObjectURL: () => {},
      });
      vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
      try {
        renderDisplay({
          configurations: [config('cfg-b', 'gemini-neon', { label: 'Careful' }), config('unrelated', 'grok-x')],
        });
        fireEvent.click(screen.getByTestId('research-results-export-btn'));
      } finally {
        Object.assign(URL, original);
      }
      const exported = JSON.parse(await blobs[0].text());
      expect(exported.results.map((r: { name: string }) => r.name)).toEqual([
        'Opus 5.5',
        'Gemini Neon (Careful)',
        'Sol 6.2',
        'grok',
      ]);
      expect(exported.results[0].model).toBe('claude-opus-5-5');
      expect(exported.configurations.map((c: { id: string }) => c.id)).toEqual(['cfg-b']);
      expect(JSON.stringify(exported)).not.toContain('gpt-4');
    });

    it('names the selected result in the selection banner', () => {
      renderDisplay({ selectedConfigId: 'cfg-b', onSelectResponse: vi.fn() });
      expect(screen.getByTestId('research-results-selection-banner')).toHaveTextContent(
        'Gemini Neon (Careful) selected.'
      );
    });
  });

  describe('reply rendering', () => {
    it('renders a reply as markdown, not as its source', () => {
      renderDisplay();
      const body = within(activeCard()).getByTestId('research-result-body');
      expect(within(body).getByTestId('ai-response-markdown')).toBeInTheDocument();
      expect(within(body).getByRole('table')).toBeInTheDocument();
      expect(body.textContent).not.toContain('| --- |');
    });

    it('shows thinking once, folded', () => {
      renderDisplay({
        results: [result('a', { model: 'gemini-neon', response: '<think>Weighing it up</think>Final' })],
      });
      const card = activeCard();
      expect(within(card).getAllByText('Thoughts')).toHaveLength(1);
      expect(within(card).queryByText('Weighing it up')).toBeNull();
      expect(within(card).getByText('Final')).toBeInTheDocument();
    });

    it('leaves out the per-turn accessories that would act on the synthetic id', () => {
      const plain = render(
        <Providers>
          <PromptReplies messageData={{ ...quest, replies: ['Plain reply'], status: 'done' }} onSendMessage={vi.fn()} />
        </Providers>
      );
      expect(screen.getByTestId('reply-accessories-stub')).toBeInTheDocument();
      expect(screen.getByTestId('enable-web-search-stub')).toBeInTheDocument();
      plain.unmount();

      renderDisplay();
      expect(screen.queryByTestId('reply-accessories-stub')).toBeNull();
      expect(screen.queryByTestId('enable-web-search-stub')).toBeNull();
    });

    it('shows an error result as an error card without selection actions', () => {
      renderDisplay({ onSelectResponse: vi.fn(), onUseModel: vi.fn() });
      fireEvent.click(screen.getAllByTestId('research-results-tab')[2]);
      const card = activeCard();
      expect(card).toHaveAttribute('data-status', 'stopped');
      expect(within(card).getByTestId('research-result-error')).toHaveTextContent('Error: Timeout after 120 seconds');
      expect(within(card).getByTestId('research-result-status')).toHaveTextContent('Error');
      expect(within(card).queryByTestId('research-result-actions')).toBeNull();
    });

    it('keeps a finished result done while stream events still arrive for it', () => {
      renderDisplay({
        results: [
          result('a', { model: 'gemini-neon', response: 'Final answer' }),
          result('b', { success: false, error: 'x' }),
        ],
      });
      act(() => {
        for (const configurationId of ['a', 'b']) {
          window.dispatchEvent(
            new CustomEvent('research-mode-stream', {
              detail: { questId: quest.id, configurationId, streamedTexts: ['late chunk'] },
            })
          );
        }
      });
      const statuses = screen
        .getAllByTestId('research-results-tab')
        .map(tab => within(tab).getByTestId('research-result-status-dot').getAttribute('data-status'));
      expect(statuses).toEqual(['done', 'stopped']);
      expect(activeCard()).toHaveAttribute('data-status', 'done');
      expect(within(activeCard()).getByText('Final answer')).toBeInTheDocument();
    });

    it('shows streamed text for a finished result that saved none', () => {
      renderDisplay({ results: [result('a', { model: 'gemini-neon', response: '' })] });
      act(() => {
        window.dispatchEvent(
          new CustomEvent('research-mode-stream', {
            detail: { questId: quest.id, configurationId: 'a', streamedTexts: ['Streamed ', 'text'] },
          })
        );
        window.dispatchEvent(
          new CustomEvent('research-mode-stream', {
            detail: { questId: 'another-quest', configurationId: 'a', streamedTexts: ['ignored'] },
          })
        );
      });
      expect(within(activeCard()).getByText('Streamed text')).toBeInTheDocument();
      expect(activeCard()).toHaveAttribute('data-status', 'done');
    });

    it('omits the token chip and keeps the metrics finite when a count is missing or invalid', () => {
      renderDisplay({
        results: [
          result('a', { model: 'gemini-neon', completionInfo: { inputTokens: Number.NaN, outputTokens: Number.NaN } }),
          result('b', { model: 'sol-6-2', completionInfo: { inputTokens: 5, outputTokens: 7 } }),
        ],
      });
      expect(within(activeCard()).queryByTestId('research-result-tokens')).toBeNull();
      fireEvent.click(screen.getByTestId('research-results-metrics-btn'));
      const metrics = screen.getByTestId('research-results-metrics');
      expect(metrics).toHaveTextContent('Total Tokens12');
      expect(metrics).toHaveTextContent('Success Rate100%');
      expect(metrics.textContent).not.toContain('NaN');
    });
  });

  describe('tab view', () => {
    it('is the default view', () => {
      renderDisplay();
      expect(screen.getByTestId('research-results-view-tabs-btn')).toHaveAttribute('aria-pressed', 'true');
      expect(screen.getByTestId('research-results-focus')).toBeInTheDocument();
      expect(screen.queryByTestId('research-results-grid')).toBeNull();
      expect(screen.getAllByTestId('research-result-card')).toHaveLength(1);
    });

    it.each([1, 2, 3, 4])('shows one tab per result and a counter for %i results', count => {
      renderDisplay({ results: FOUR_RESULTS.slice(0, count) });
      expect(screen.getAllByTestId('research-results-tab')).toHaveLength(count);
      expect(counter()).toBe(`1 / ${count}`);
      expect(screen.getByTestId('research-results-next-btn')).toHaveProperty('disabled', count < 2);
    });

    it('steps with previous and next, wrapping at both ends', () => {
      renderDisplay();
      const next = screen.getByTestId('research-results-next-btn');
      const previous = screen.getByTestId('research-results-prev-btn');
      fireEvent.click(next);
      expect(counter()).toBe('2 / 4');
      expect(within(activeCard()).getByTestId('research-result-title')).toHaveTextContent('Gemini Neon');
      fireEvent.click(next);
      fireEvent.click(next);
      fireEvent.click(next);
      expect(counter()).toBe('1 / 4');
      fireEvent.click(previous);
      expect(counter()).toBe('4 / 4');
      expect(within(activeCard()).getByTestId('research-result-title')).toHaveTextContent('grok');
    });

    it('jumps to a result from its tab', () => {
      renderDisplay();
      fireEvent.click(screen.getAllByTestId('research-results-tab')[2]);
      expect(counter()).toBe('3 / 4');
      expect(screen.getAllByTestId('research-results-tab')[2]).toHaveAttribute('aria-selected', 'true');
    });

    it('steps with the arrow keys pressed inside the block, wrapping', () => {
      renderDisplay();
      fireEvent.keyDown(block(), { key: 'ArrowRight' });
      expect(counter()).toBe('2 / 4');
      fireEvent.keyDown(within(activeCard()).getByTestId('research-result-body'), { key: 'ArrowLeft' });
      fireEvent.keyDown(block(), { key: 'ArrowLeft' });
      expect(counter()).toBe('4 / 4');
    });

    it('moves one step when the arrow key is pressed on a tab', () => {
      renderDisplay();
      const [first] = screen.getAllByTestId('research-results-tab');
      act(() => first.focus());
      fireEvent.keyDown(first, { key: 'ArrowRight' });
      expect(counter()).toBe('2 / 4');
    });

    it.each([
      ['an input', () => document.createElement('input')],
      ['a textarea', () => document.createElement('textarea')],
      [
        'a contenteditable',
        () => {
          const node = document.createElement('div');
          node.setAttribute('contenteditable', 'true');
          return node;
        },
      ],
    ])('ignores arrow keys typed into %s', (_, make) => {
      renderDisplay();
      const field = make();
      within(activeCard()).getByTestId('research-result-body').appendChild(field);
      fireEvent.keyDown(field, { key: 'ArrowRight' });
      expect(counter()).toBe('1 / 4');
    });

    it.each(['ctrlKey', 'altKey', 'metaKey'])('ignores arrow keys held with %s', modifier => {
      renderDisplay();
      fireEvent.keyDown(block(), { key: 'ArrowRight', [modifier]: true });
      expect(counter()).toBe('1 / 4');
    });

    it('ignores arrow keys pressed outside the block', () => {
      renderDisplay();
      fireEvent.keyDown(document.body, { key: 'ArrowRight' });
      fireEvent.keyDown(window, { key: 'ArrowRight' });
      expect(counter()).toBe('1 / 4');
    });

    it('does not widen the block', () => {
      stubLayout(910, 2000);
      renderDisplay({}, { inPane: true });
      expect(block()).not.toHaveAttribute('data-widened');
    });
  });

  describe('grid view', () => {
    const showGrid = () => fireEvent.click(screen.getByTestId('research-results-view-grid-btn'));
    const columns = () => screen.getByTestId('research-results-grid').getAttribute('data-columns');

    it.each([
      [1, '1'],
      [2, '2'],
      [3, '1'],
      [4, '2'],
    ])('lays out %i results in the 910px chat column as %s columns', (count, expected) => {
      stubLayout(910);
      renderDisplay({ results: FOUR_RESULTS.slice(0, count) });
      showGrid();
      expect(columns()).toBe(expected);
      expect(screen.getAllByTestId('research-result-card')).toHaveLength(count);
    });

    it.each([
      [2, 2000, '2', 1456],
      [3, 2000, '3', 1952],
      [4, 2000, '4', 1952],
      [4, 1400, '2', 1352],
    ])('widens %i results to a %ipx chat pane as %s columns', (count, paneWidth, expected, width) => {
      stubLayout(910, paneWidth);
      renderDisplay({ results: FOUR_RESULTS.slice(0, count) }, { inPane: true });
      showGrid();
      expect(block()).toHaveAttribute('data-widened', 'true');
      expect(block().style.width).toBe(`${width}px`);
      expect(block().style.marginLeft).toBe(`${Math.round((paneWidth - width) / 2 - (paneWidth - 910) / 2)}px`);
      expect(columns()).toBe(expected);
    });

    it('stays in its column outside a chat pane, for a single result, or when the pane is no wider', () => {
      stubLayout(910, 0);
      const { unmount } = renderDisplay();
      showGrid();
      expect(block()).not.toHaveAttribute('data-widened');
      unmount();

      stubLayout(910, 2000);
      const single = renderDisplay({ results: FOUR_RESULTS.slice(0, 1) }, { inPane: true });
      showGrid();
      expect(block()).not.toHaveAttribute('data-widened');
      single.unmount();

      stubLayout(900, 940);
      renderDisplay({}, { inPane: true });
      showGrid();
      expect(block()).not.toHaveAttribute('data-widened');
    });

    it('keeps the selection actions in a footer outside the scrolling body', () => {
      renderDisplay({ onSelectResponse: vi.fn() });
      showGrid();
      const [card] = screen.getAllByTestId('research-result-card');
      const actions = within(card).getByTestId('research-result-actions');
      expect(within(card).getByTestId('research-result-body').contains(actions)).toBe(false);
    });

    it('offers sync scrolling only in the grid', () => {
      renderDisplay();
      expect(screen.queryByTestId('research-results-sync-btn')).toBeNull();
      showGrid();
      const sync = screen.getByTestId('research-results-sync-btn');
      expect(sync).toHaveAttribute('aria-pressed', 'true');
      fireEvent.click(sync);
      expect(sync).toHaveAttribute('aria-pressed', 'false');
    });
  });

  describe('accordion view', () => {
    it('lists every result with the first expanded', () => {
      renderDisplay();
      fireEvent.click(screen.getByTestId('research-results-view-accordion-btn'));
      const accordion = screen.getByTestId('research-results-accordion');
      expect(
        within(accordion)
          .getAllByTestId('research-result-title')
          .map(t => t.textContent)
      ).toEqual(['Opus 5.5', 'Gemini Neon', 'Sol 6.2', 'grok']);
      expect(within(accordion).getByRole('table')).toBeInTheDocument();
    });
  });

  describe('full-screen comparison', () => {
    const modalCounter = () => within(modal()).getByTestId('research-compare-counter').textContent;
    const singleTitle = () =>
      within(within(modal()).getByTestId('research-compare-single')).getAllByTestId('research-result-title')[0]
        .textContent;

    it('opens side by side from the header, one column per result', () => {
      renderDisplay();
      fireEvent.click(screen.getByTestId('research-results-fullscreen-btn'));
      const columns = within(modal()).getByTestId('research-compare-columns');
      expect(within(columns).getAllByTestId('research-result-card')).toHaveLength(4);
      expect(within(modal()).getAllByTestId('research-compare-chip')).toHaveLength(4);
      expect(within(modal()).getByTestId('research-compare-sync-btn')).toBeInTheDocument();
      expect(modalCounter()).toBe('1 / 4');
    });

    it("opens a card's result alone from its expand button", () => {
      renderDisplay();
      fireEvent.click(screen.getByTestId('research-results-view-grid-btn'));
      const cards = screen.getAllByTestId('research-result-card');
      fireEvent.click(within(cards[2]).getByTestId('research-result-expand-btn'));
      expect(within(modal()).getByTestId('research-compare-single')).toBeInTheDocument();
      expect(modalCounter()).toBe('3 / 4');
      expect(singleTitle()).toBe('Sol 6.2');
      expect(within(modal()).queryByTestId('research-compare-sync-btn')).toBeNull();
    });

    it('switches layout', () => {
      renderDisplay();
      fireEvent.click(screen.getByTestId('research-results-fullscreen-btn'));
      fireEvent.click(within(modal()).getByTestId('research-compare-layout-single-btn'));
      expect(within(modal()).getByTestId('research-compare-single')).toBeInTheDocument();
      expect(within(modal()).queryByTestId('research-compare-columns')).toBeNull();
      fireEvent.click(within(modal()).getByTestId('research-compare-layout-side-btn'));
      expect(within(modal()).getByTestId('research-compare-columns')).toBeInTheDocument();
    });

    it('jumps with number keys, steps and wraps with the arrows, and jumps from a chip', () => {
      renderDisplay();
      fireEvent.click(within(activeCard()).getByTestId('research-result-expand-btn'));
      const dialog = modal();
      fireEvent.keyDown(dialog, { key: '4' });
      expect(singleTitle()).toBe('grok');
      fireEvent.keyDown(dialog, { key: 'ArrowRight' });
      expect(modalCounter()).toBe('1 / 4');
      fireEvent.keyDown(dialog, { key: 'ArrowLeft' });
      expect(modalCounter()).toBe('4 / 4');
      fireEvent.keyDown(dialog, { key: '2' });
      expect(singleTitle()).toBe('Gemini Neon');
      fireEvent.keyDown(dialog, { key: '9' });
      fireEvent.keyDown(dialog, { key: '3', ctrlKey: true });
      expect(modalCounter()).toBe('2 / 4');
      fireEvent.click(within(dialog).getByTestId('research-compare-next-btn'));
      expect(modalCounter()).toBe('3 / 4');
      fireEvent.click(within(dialog).getAllByTestId('research-compare-chip')[0]);
      expect(singleTitle()).toBe('Opus 5.5');
      expect(within(dialog).getAllByTestId('research-compare-chip')[0]).toHaveAttribute('aria-pressed', 'true');
    });

    it('does not move the inline tabs while keys are pressed in the full-screen view', () => {
      renderDisplay();
      fireEvent.click(screen.getByTestId('research-results-fullscreen-btn'));
      fireEvent.keyDown(modal(), { key: 'ArrowRight' });
      expect(modalCounter()).toBe('2 / 4');
      expect(counter()).toBe('1 / 4');
    });

    it('closes on Escape and from the close button', () => {
      renderDisplay();
      fireEvent.click(screen.getByTestId('research-results-fullscreen-btn'));
      fireEvent.keyDown(modal(), { key: 'Escape' });
      expect(screen.queryByTestId('research-compare-modal')).toBeNull();
      fireEvent.click(screen.getByTestId('research-results-fullscreen-btn'));
      fireEvent.click(within(modal()).getByTestId('research-compare-close-btn'));
      expect(screen.queryByTestId('research-compare-modal')).toBeNull();
    });

    it('offers the per-result actions in both layouts, reflecting the selection', () => {
      const onSelectResponse = vi.fn().mockResolvedValue(undefined);
      renderDisplay({ onSelectResponse, selectedConfigId: 'cfg-b' });
      fireEvent.click(screen.getByTestId('research-results-fullscreen-btn'));
      const columnButtons = within(modal()).getAllByTestId('research-result-select-btn');
      expect(columnButtons).toHaveLength(3);
      expect(columnButtons.map(b => b.getAttribute('aria-pressed'))).toEqual(['false', 'true', 'false']);
      fireEvent.click(within(modal()).getByTestId('research-compare-layout-single-btn'));
      fireEvent.keyDown(modal(), { key: '2' });
      expect(within(modal()).getByTestId('research-result-select-btn')).toHaveTextContent(
        'Selected (click to deselect)'
      );
    });
  });

  describe('selection', () => {
    it('selects a result with its config id, response and named model', async () => {
      const selection = deferred();
      const onSelectResponse = vi.fn(() => selection.promise);
      renderDisplay({ onSelectResponse });
      fireEvent.click(within(activeCard()).getByTestId('research-result-select-btn'));
      expect(onSelectResponse).toHaveBeenCalledWith('cfg-a', `## Summary\n\n${TABLE}`, {
        model: 'claude-opus-5-5',
        label: 'Opus 5.5',
      });
      expect(within(activeCard()).getByTestId('research-result-select-btn')).toHaveTextContent('Selecting...');
      await act(async () => selection.resolve());
      expect(within(activeCard()).getByTestId('research-result-select-btn')).toHaveTextContent(
        'Select for Conversation'
      );
    });

    it('passes no model for an old result whose model is unknown', () => {
      const onSelectResponse = vi.fn().mockResolvedValue(undefined);
      renderDisplay({ onSelectResponse, results: [result('old')] });
      fireEvent.click(within(activeCard()).getByTestId('research-result-select-btn'));
      expect(onSelectResponse).toHaveBeenCalledWith('old', 'Answer from old', { model: undefined, label: 'Model 1' });
    });

    it('deselects the selected result', async () => {
      const onDeselectResponse = vi.fn().mockResolvedValue(undefined);
      const onSelectResponse = vi.fn();
      renderDisplay({ onSelectResponse, onDeselectResponse, selectedConfigId: 'cfg-a' });
      const button = within(activeCard()).getByTestId('research-result-select-btn');
      expect(button).toHaveTextContent('Selected (click to deselect)');
      await act(async () => fireEvent.click(button));
      expect(onDeselectResponse).toHaveBeenCalledTimes(1);
      expect(onSelectResponse).not.toHaveBeenCalled();
    });

    it('never lets a superseded selection clear the loading state of a newer one', async () => {
      const first = deferred();
      const second = deferred();
      const onSelectResponse = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
      const view = renderDisplay({ onSelectResponse });
      fireEvent.click(within(activeCard()).getByTestId('research-result-select-btn'));

      view.rerenderWith({ quest: { ...quest, id: 'quest-2' } });
      const button = () => within(activeCard()).getByTestId('research-result-select-btn');
      expect(button()).toHaveTextContent('Select for Conversation');
      fireEvent.click(button());
      expect(button()).toHaveTextContent('Selecting...');

      await act(async () => first.resolve());
      expect(button()).toHaveTextContent('Selecting...');
      await act(async () => second.resolve());
      expect(button()).toHaveTextContent('Select for Conversation');
    });

    it("adopts the result's configuration, or its stored model when the configuration is gone", () => {
      const onUseModel = vi.fn();
      renderDisplay({
        onUseModel,
        results: [
          result('kept', { model: 'gemini-neon' }),
          result('gone', { model: 'sol-6-2', label: 'Wide' }),
          result('old'),
        ],
        configurations: [config('kept', 'gemini-neon', { parameters: { temperature: 0.3 } })],
      });
      fireEvent.click(within(activeCard()).getByTestId('research-result-use-model-btn'));
      expect(onUseModel).toHaveBeenLastCalledWith(
        expect.objectContaining({ id: 'kept', model: 'gemini-neon', parameters: { temperature: 0.3 } })
      );
      expect(toastSuccess).toHaveBeenLastCalledWith('Now using Gemini Neon as your default model');

      fireEvent.click(screen.getByTestId('research-results-next-btn'));
      fireEvent.click(within(activeCard()).getByTestId('research-result-use-model-btn'));
      expect(onUseModel).toHaveBeenLastCalledWith({
        id: 'gone',
        enabled: true,
        model: 'sol-6-2',
        label: 'Wide',
        parameters: {},
      });

      fireEvent.click(screen.getByTestId('research-results-next-btn'));
      expect(within(activeCard()).queryByTestId('research-result-use-model-btn')).toBeNull();
    });
  });
});
