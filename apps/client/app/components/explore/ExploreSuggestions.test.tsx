// @vitest-environment jsdom
import React, { useRef } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import type { ExploreSuggestion } from '@bike4mind/common';
import { getThemeConfig } from '@client/app/utils/themes';
import { useStreamingState } from '@client/app/hooks/useStreamingState';

type ToastOptions = { action: { label: string; onClick: () => void } };
const h = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  success: vi.fn<(message: string, options: ToastOptions) => void>(),
  error: vi.fn(),
  log: vi.fn(),
  available: true,
}));
vi.mock('@/app/contexts/ApiContext', () => ({ api: { get: h.get, post: h.post } }));
vi.mock('sonner', () => ({ toast: { success: h.success, error: h.error } }));
vi.mock('@client/app/hooks/data/analytics', () => ({ useLogEvent: () => ({ mutate: h.log }) }));
vi.mock('@client/app/hooks/useExploreEnabled', () => ({ useExploreEnabled: () => ({ available: h.available }) }));
vi.mock('@tanstack/react-router', () => ({ createLink: (component: unknown) => component }));
vi.mock('next/dynamic', () => ({
  default: () => (props: { title: string; surface: string; onClose: () => void }) => (
    <button data-testid="review" onClick={props.onClose}>
      {props.surface} {props.title}
    </button>
  ),
}));

import { useExploreSuggestions } from '@client/app/hooks/data/exploreSuggestions';
import { ArtifactSharePrompt } from './ArtifactSharePrompt';
import { ExploreSuggestions } from './ExploreSuggestions';
import { ExploreEmpty } from './ExploreStates';

const theme = extendTheme({ ...getThemeConfig() });
const suggestion = (artifactId: string, editCount = 6): ExploreSuggestion => ({
  artifactId,
  type: 'html',
  title: `Title ${artifactId}`,
  editCount,
});
/** What the server would answer; a dismissal takes one out and an undo puts it back. */
let offered: ExploreSuggestion[];

function Row() {
  const headingRef = useRef<HTMLHeadingElement>(null);
  return (
    <>
      <h1 ref={headingRef} tabIndex={-1}>
        Explore
      </h1>
      <ExploreSuggestions suggestions={useExploreSuggestions({ enabled: true })} pageHeadingRef={headingRef} />
    </>
  );
}
function Panel({ artifactId = 'a', version }: { artifactId?: string | null; version?: number }) {
  const ref = useRef<HTMLDivElement>(null);
  return (
    <>
      <div ref={ref} tabIndex={-1} data-testid="content" />
      <ArtifactSharePrompt
        artifact={artifactId === null ? null : { id: artifactId, version, title: `Title ${artifactId}` }}
        returnFocusRef={ref}
      />
    </>
  );
}
const Providers = ({ children }: React.PropsWithChildren) => {
  const [client] = React.useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }));
  return (
    <QueryClientProvider client={client}>
      <CssVarsProvider theme={theme}>{children}</CssVarsProvider>
    </QueryClientProvider>
  );
};
const show = (element: React.ReactElement) => render(element, { wrapper: Providers });
const logged = () => h.log.mock.calls.map(([event]) => event);
const prompt = () => screen.queryByTestId('artifact-share-prompt');

beforeEach(() => {
  vi.clearAllMocks();
  h.available = true;
  offered = [suggestion('a'), suggestion('b', 1)];
  const all = [...offered];
  h.get.mockImplementation(async (_url: string, config?: { params?: { artifactId?: string } }) => ({
    data: {
      suggestions: offered.filter(({ artifactId }) => (config?.params?.artifactId ?? artifactId) === artifactId),
    },
  }));
  h.post.mockImplementation(async (url: string, { action }: { action: string }) => {
    const id = url.split('/').pop();
    offered = all.filter(item => (item.artifactId === id ? action === 'undo' : offered.includes(item)));
  });
  useStreamingState.setState({ sessions: new Map() } as never);
});

describe('the row on Discover', () => {
  it('shows each suggestion with how often it was edited, and counts being shown once without a title', async () => {
    show(<Row />);
    expect(await screen.findAllByTestId('explore-suggestion')).toHaveLength(2);
    expect(screen.getByText('Edited 6 times')).toBeInTheDocument();
    expect(screen.getByText('Edited once')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Review and publish Title a' })).toBeInTheDocument();
    expect(logged()).toEqual([{ type: 'Explore Suggestion Shown', metadata: { surface: 'explore' } }]);
  });

  it.each([
    ['there are none', () => (offered = [])],
    ['they cannot be loaded', () => h.get.mockRejectedValue(new Error('down'))],
  ])('is not there when %s', async (_name, arrange) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    arrange();
    show(<Row />);
    await waitFor(() => expect(h.get).toHaveBeenCalled());
    await act(async () => undefined);
    expect(screen.queryByTestId('explore-suggestions')).toBeNull();
    expect(h.error).not.toHaveBeenCalled();
    expect(logged()).toEqual([]);
    warn.mockRestore();
  });

  it('dismisses one for good, moves focus on and can take it back', async () => {
    show(<Row />);
    fireEvent.click(await screen.findByRole('button', { name: 'Stop suggesting Title a' }));
    await waitFor(() => expect(screen.queryByText('Title a')).toBeNull());
    expect(screen.getByRole('heading', { name: 'Ready to share?' })).toHaveFocus();
    expect(h.post).toHaveBeenCalledWith('/api/explore/suggestions/a', { action: 'dismiss' });
    await waitFor(() => expect(h.success).toHaveBeenCalled());
    const [message, { action }] = h.success.mock.calls[0];
    expect([message, action.label]).toEqual(["We won't suggest this again", 'Undo']);

    act(() => action.onClick());
    expect(await screen.findByText('Title a')).toBeInTheDocument();
    expect(h.post).toHaveBeenLastCalledWith('/api/explore/suggestions/a', { action: 'undo' });
  });

  it('brings a suggestion back when the dismissal was not saved', async () => {
    h.post.mockRejectedValue(new Error('down'));
    show(<Row />);
    fireEvent.click(await screen.findByRole('button', { name: 'Stop suggesting Title a' }));
    await waitFor(() => expect(h.error).toHaveBeenCalled());
    expect(await screen.findByText('Title a')).toBeInTheDocument();
    expect(h.success).not.toHaveBeenCalled();
  });

  it('gives focus to the page heading when the last one goes', async () => {
    offered = [suggestion('a')];
    show(<Row />);
    fireEvent.click(await screen.findByRole('button', { name: 'Stop suggesting Title a' }));
    expect(screen.getByRole('heading', { name: 'Explore' })).toHaveFocus();
    await waitFor(() => expect(screen.queryByTestId('explore-suggestions')).toBeNull());
  });

  it('opens the review and gives focus back', async () => {
    show(<Row />);
    const button = await screen.findByTestId('explore-suggestion-review-a');
    fireEvent.click(button);
    expect(screen.getByTestId('review')).toHaveTextContent('explore Title a');
    fireEvent.click(screen.getByTestId('review'));
    await waitFor(() => expect(button).toHaveFocus());
  });

  it('keeps an open review while the row itself comes and goes', async () => {
    const headingRef = { current: null };
    const { rerender } = show(<ExploreSuggestions suggestions={[suggestion('a')]} pageHeadingRef={headingRef} />);
    fireEvent.click(await screen.findByTestId('explore-suggestion-review-a'));
    rerender(<ExploreSuggestions suggestions={[]} pageHeadingRef={headingRef} />);
    expect(screen.queryByTestId('explore-suggestions')).toBeNull();
    expect(screen.getByTestId('review')).toHaveTextContent('explore Title a');
  });

  it('keeps the suggestions on screen when loading them again fails', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <CssVarsProvider theme={theme}>
          <Row />
        </CssVarsProvider>
      </QueryClientProvider>
    );
    await screen.findByTestId('explore-suggestions');
    vi.spyOn(console, 'warn').mockImplementationOnce(() => undefined);
    h.get.mockRejectedValue(new Error('down'));
    await act(() => client.invalidateQueries());
    expect(screen.getAllByTestId('explore-suggestion')).toHaveLength(2);
    expect(h.error).not.toHaveBeenCalled();
  });
});

describe('the empty panel', () => {
  it('points at the suggestions below it, with no button', () => {
    show(<ExploreEmpty addable={{ count: 0, add: vi.fn() } as never} hasSuggestions />);
    expect(screen.getByTestId('explore-empty')).toHaveTextContent(
      "Be one of the first. Start with something you've already made."
    );
    expect(screen.queryByRole('button')).toBeNull();
  });
});

describe('the prompt under an artifact', () => {
  it('shows for a suggested artifact and opens its review', async () => {
    show(<Panel version={3} />);
    fireEvent.click(await screen.findByTestId('artifact-share-prompt-review-btn'));
    expect(screen.getByTestId('review')).toHaveTextContent('artifact Title a');
    expect(logged()).toEqual([{ type: 'Explore Suggestion Shown', metadata: { surface: 'artifact' } }]);
  });

  it.each([
    ['another artifact is opened', 'b'],
    ['nothing that can be shared is open', null],
  ])('keeps an open review when %s, for the artifact it was opened on', async (_name, next) => {
    const { rerender } = show(<Panel version={3} />);
    fireEvent.click(await screen.findByTestId('artifact-share-prompt-review-btn'));
    rerender(<Panel artifactId={next} version={3} />);
    expect(screen.getByTestId('review')).toHaveTextContent('artifact Title a');
  });

  it.each([
    ['it has fewer than three versions', () => 2],
    ['it has no saved version', () => undefined],
    ['Explore is off', () => ((h.available = false), 3)],
  ])('does not ask the server when %s', (_name, version) => {
    show(<Panel version={version()} />);
    expect(h.get).not.toHaveBeenCalled();
    expect(prompt()).toBeNull();
  });

  it('waits while a response is generating', async () => {
    act(() => useStreamingState.getState().startStreaming('chat'));
    show(<Panel version={3} />);
    await waitFor(() => expect(h.get).toHaveBeenCalled());
    await act(async () => undefined);
    expect(prompt()).toBeNull();
    act(() => useStreamingState.getState().completeStreaming('chat'));
    expect(await screen.findByTestId('artifact-share-prompt')).toBeInTheDocument();
  });

  it('goes away on Not now, leaving focus on the artifact', async () => {
    show(<Panel version={3} />);
    fireEvent.click(await screen.findByTestId('artifact-share-prompt-dismiss-btn'));
    await waitFor(() => expect(prompt()).toBeNull());
    expect(screen.getByTestId('content')).toHaveFocus();
    expect(h.post).toHaveBeenCalledWith('/api/explore/suggestions/a', { action: 'dismiss' });
  });
});
