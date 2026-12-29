// @vitest-environment jsdom
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { EXPLORE_AUDIENCE_CHANGED, type ExploreSuggestionReview } from '@bike4mind/common';
import { getThemeConfig } from '@client/app/utils/themes';
import { useUser } from '@client/app/contexts/UserContext';

type ToastOptions = { action: { label: string; onClick: () => void } };
const h = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  publish: vi.fn(),
  findPublished: vi.fn(),
  openInNewTab: vi.fn(),
  success: vi.fn<(message: string, options: ToastOptions) => void>(),
  preview: { fail: false, silent: false },
}));
vi.mock('@/app/contexts/ApiContext', () => ({ api: { get: h.get, post: h.post } }));
vi.mock('sonner', () => ({ toast: { success: h.success, error: vi.fn() } }));
vi.mock('@client/app/utils/externalLinks', () => ({ openInNewTab: h.openInNewTab }));
vi.mock('@client/app/utils/publishApi', () => ({
  publishArtifactBundle: h.publish,
  findPublishedByArtifact: h.findPublished,
  toArtifactSharePath: (tier: string, scopeId: string, slug: string) => `/p/${tier}/${scopeId}/${slug}`,
}));
vi.mock('@client/config/general', async importOriginal => ({
  ...(await importOriginal<object>()),
  getBrandName: () => 'Bike4Mind',
}));
vi.mock('@tanstack/react-router', () => ({ createLink: (component: unknown) => component }));
vi.mock('./ExploreReviewPreview', async () => {
  const ReactModule = await import('react');
  return {
    PreviewLoading: () => <div data-testid="preview-loading" />,
    ExploreReviewPreview: (props: {
      review: ExploreSuggestionReview;
      onReady: () => void;
      onError: (reason?: string) => void;
    }) => {
      const { onReady, onError } = props;
      ReactModule.useEffect(() => {
        if (h.preview.silent) return;
        if (h.preview.fail) onError();
        else onReady();
      }, [onReady, onError]);
      return <div data-testid="preview-content">{props.review.content}</div>;
    },
  };
});

import { ExploreReviewDialog } from './ExploreReviewDialog';

const theme = extendTheme({ ...getThemeConfig() });
const REVIEW: ExploreSuggestionReview = {
  artifactId: 'a1',
  type: 'html',
  title: 'Launch tracker',
  version: 4,
  content: '<p>v4</p>',
  dependencies: [],
  audience: 'members',
};
const PAGE = { publicId: 'p1', url: '/p/u/u1/launch' };
const httpError = (status: number, error?: string, code?: string) =>
  Object.assign(new Error('Request failed'), { isAxiosError: true, response: { status, data: { error, code } } });

let current: ExploreSuggestionReview | Error;
let added: { count: number } | Error;
const onClose = vi.fn();
const onPublished = vi.fn();
const onMoreOptions = vi.fn();

function open() {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <CssVarsProvider theme={theme}>
        <ExploreReviewDialog
          artifactId="a1"
          title="Launch tracker"
          onClose={onClose}
          onPublished={onPublished}
          onMoreOptions={onMoreOptions}
        />
      </CssVarsProvider>
    </QueryClientProvider>
  );
}
const checkbox = () => screen.getByTestId<HTMLInputElement>('explore-review-checked');
const publishButton = () => screen.getByTestId('explore-review-publish-btn');
const notice = () => screen.findByTestId('explore-review-notice');
async function openAndPublish() {
  open();
  await screen.findByTestId('preview-content');
  fireEvent.click(checkbox());
  fireEvent.click(publishButton());
}
const listingCalls = () => h.post.mock.calls.filter(([url]) => url === '/api/explore/my-pages');

beforeEach(() => {
  vi.clearAllMocks();
  h.preview = { fail: false, silent: false };
  current = REVIEW;
  added = { count: 1 };
  h.get.mockImplementation(async (url: string) => {
    if (url === '/api/explore/my-pages') return { data: { pages: [], audience: 'everyone' } };
    if (current instanceof Error) throw current;
    return { data: current };
  });
  h.post.mockImplementation(async () => {
    if (added instanceof Error) throw added;
    return { data: { count: added.count } };
  });
  h.publish.mockResolvedValue(PAGE);
  h.findPublished.mockResolvedValue(null);
  useUser.setState({ currentUser: { id: 'u1' } as never });
});

describe('the review', () => {
  it('says who will see it and publishes nothing until the box is ticked', async () => {
    open();
    await screen.findByTestId('preview-content');
    const facts = screen.getByTestId('explore-review-facts');
    expect(facts).toHaveTextContent('Anyone with the link can open it, even without signing in.');
    expect(facts).toHaveTextContent(
      'Anyone signed in to Bike4Mind can find it in Explore, shown with your name and avatar.'
    );
    expect(checkbox()).not.toBeChecked();
    expect(publishButton()).toBeDisabled();
    fireEvent.click(checkbox());
    expect(publishButton()).toBeEnabled();
    expect(h.publish).not.toHaveBeenCalled();
  });

  it('says anyone can find it when Explore is open to everyone', async () => {
    current = { ...REVIEW, audience: 'everyone' };
    open();
    await screen.findByTestId('preview-content');
    expect(screen.getByTestId('explore-review-facts')).toHaveTextContent(
      'Anyone can find it in Explore, shown with your name and avatar.'
    );
  });

  it('cannot be confirmed before the preview is drawn', async () => {
    h.preview.silent = true;
    open();
    await screen.findByTestId('preview-content');
    expect(checkbox()).toBeDisabled();
    expect(publishButton()).toBeDisabled();
  });

  it.each([
    ['the preview breaks', () => (h.preview.fail = true)],
    ['the artifact cannot be read', () => (current = httpError(500))],
  ])('cannot be published when %s', async (_name, arrange) => {
    arrange();
    open();
    expect(await screen.findByTestId('explore-review-preview-failed')).toHaveTextContent(
      "Couldn't show a preview, so it can't be published from here."
    );
    expect(screen.getByTestId('explore-review-open-artifact')).toBeInTheDocument();
    expect(checkbox()).toBeDisabled();
    expect(publishButton()).toBeDisabled();
  });

  it('hands the version on screen to the full publish dialog', async () => {
    open();
    await screen.findByTestId('preview-content');
    await waitFor(() => expect(screen.getByTestId('explore-review-more-options-btn')).toBeEnabled());
    fireEvent.click(screen.getByTestId('explore-review-more-options-btn'));
    expect(onMoreOptions).toHaveBeenCalledWith(REVIEW);
  });

  it.each([
    ['is still loading', { fail: false, silent: true }],
    ['failed', { fail: true, silent: false }],
  ])('does not open the full publish dialog while the preview %s', async (_name, preview) => {
    h.preview = preview;
    open();
    await screen.findByTestId('explore-review-more-options-btn');
    await waitFor(() => expect(h.get).toHaveBeenCalled());
    await act(async () => undefined);
    expect(screen.getByTestId('explore-review-more-options-btn')).toBeDisabled();
  });
});

describe('publishing', () => {
  it('publishes exactly what was previewed, lists it for the audience shown and offers the page', async () => {
    current = { ...REVIEW, type: 'react', files: { chart: 'export default 1' } };
    await openAndPublish();
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(h.publish).toHaveBeenCalledExactlyOnceWith({
      artifactId: 'a1',
      type: 'react',
      content: '<p>v4</p>',
      reactFiles: { chart: 'export default 1' },
      title: 'Launch tracker',
      userId: 'u1',
      visibility: 'public',
    });
    expect(listingCalls()).toEqual([['/api/explore/my-pages', { publicIds: ['p1'], audience: 'members' }]]);
    expect(onPublished).toHaveBeenCalledOnce();
    const [message, options] = h.success.mock.calls[0];
    expect(message).toBe('Published to Explore');
    expect(options.action.label).toBe('View page');
    options.action.onClick();
    expect(h.openInNewTab).toHaveBeenCalledWith('/p/u/u1/launch');
  });

  it.each<[string, Partial<ExploreSuggestionReview>]>([
    ['a new version', { version: 5, content: '<p>v5</p>' }],
    ['a new title', { title: 'Renamed' }],
    ['a changed file it imports', { files: { chart: 'changed' } }],
  ])('stops for %s, shows it and asks again', async (_name, change) => {
    open();
    await screen.findByTestId('preview-content');
    fireEvent.click(checkbox());
    current = { ...REVIEW, ...change };
    fireEvent.click(publishButton());
    expect(await notice()).toHaveTextContent('This artifact changed since you opened it.');
    expect(h.publish).not.toHaveBeenCalled();
    expect(checkbox()).not.toBeChecked();
    expect(publishButton()).toBeDisabled();
    expect(screen.getByTestId('preview-content')).toHaveTextContent(change.content ? 'v5' : 'v4');

    await waitFor(() => expect(checkbox()).toBeEnabled());
    fireEvent.click(checkbox());
    fireEvent.click(publishButton());
    await waitFor(() => expect(h.publish).toHaveBeenCalledOnce());
    const { content, title, files } = { ...REVIEW, ...change };
    expect(h.publish).toHaveBeenCalledWith(expect.objectContaining({ content, title, reactFiles: files }));
  });

  it('publishes the previewed version even when the artifact changes while it is going out', async () => {
    h.publish.mockImplementation(async () => {
      current = { ...REVIEW, version: 5, content: '<p>v5</p>' };
      return PAGE;
    });
    await openAndPublish();
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(h.publish).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ content: '<p>v4</p>' }));
  });

  it('stops when who can find it changed, shows that and asks again', async () => {
    open();
    await screen.findByTestId('preview-content');
    fireEvent.click(checkbox());
    current = { ...REVIEW, audience: 'everyone' };
    fireEvent.click(publishButton());
    expect(await notice()).toHaveTextContent('Who can find pages in Explore has changed.');
    expect(screen.getByTestId('explore-review-facts')).toHaveTextContent('Anyone can find it in Explore');
    expect(h.publish).not.toHaveBeenCalled();
    expect(checkbox()).not.toBeChecked();
  });

  it('stops for good when the artifact can no longer be suggested', async () => {
    open();
    await screen.findByTestId('preview-content');
    fireEvent.click(checkbox());
    current = httpError(404);
    fireEvent.click(publishButton());
    expect(await notice()).toHaveTextContent("can't be published from here anymore");
    expect(screen.getByTestId('explore-review-open-artifact')).toBeInTheDocument();
    expect(publishButton()).toBeDisabled();
    expect(h.publish).not.toHaveBeenCalled();
  });

  it('shows progress and cannot be closed or pressed twice meanwhile', async () => {
    let finish: (page: typeof PAGE) => void = () => undefined;
    h.publish.mockImplementation(() => new Promise(resolve => (finish = resolve)));
    await openAndPublish();
    await waitFor(() => expect(h.publish).toHaveBeenCalled());
    expect(publishButton()).toHaveTextContent('Publishing...');
    expect(publishButton()).toBeDisabled();
    fireEvent.keyDown(screen.getByTestId('explore-review-dialog'), { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => finish(PAGE));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  });
});

describe('when publishing fails', () => {
  it('says it is still private only after checking, and lets it be tried again', async () => {
    h.publish.mockRejectedValueOnce(httpError(500));
    await openAndPublish();
    const shown = await notice();
    expect(shown).toHaveTextContent("Couldn't publish this. It's still private. Try again.");
    await waitFor(() => expect(shown).toHaveFocus());
    expect(checkbox()).toBeChecked();
    fireEvent.click(publishButton());
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it('gives the reason the server refused with', async () => {
    h.publish.mockRejectedValueOnce(httpError(429, 'You have reached your publish limit.'));
    await openAndPublish();
    expect(await notice()).toHaveTextContent("It's still private. You have reached your publish limit.");
  });

  it('gives the reason a page cannot have this content', async () => {
    const refused = httpError(422, 'Validation failed');
    Object.assign(refused.response.data, { violations: [{ message: 'Remote scripts are not allowed.' }] });
    h.publish.mockRejectedValueOnce(refused);
    await openAndPublish();
    expect(await notice()).toHaveTextContent("It's still private. Remote scripts are not allowed.");
  });

  it.each([
    ['no answer came', Object.assign(new Error('Network Error'), { isAxiosError: true })],
    ['the gateway gave up waiting', httpError(504)],
  ])('does not claim it is private when %s, and lists the page if it appears', async (_name, error) => {
    h.publish.mockRejectedValueOnce(error);
    await openAndPublish();
    expect(await notice()).toHaveTextContent("Couldn't tell whether this was published.");
    expect(screen.getByTestId('explore-review-more-options-btn')).toBeDisabled();

    current = httpError(404);
    h.findPublished.mockResolvedValue({ publicId: 'p9', tier: 'user', scopeId: 'u1', slug: 's' });
    fireEvent.click(publishButton());
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(h.publish).toHaveBeenCalledOnce();
    expect(listingCalls()[0][1]).toEqual({ publicIds: ['p9'], audience: 'members' });
  });

  it('still cannot tell on the next try while nothing can be found', async () => {
    h.publish.mockRejectedValueOnce(httpError(504));
    await openAndPublish();
    await notice();
    current = httpError(500);
    fireEvent.click(publishButton());
    await waitFor(() => expect(h.findPublished).toHaveBeenCalled());
    await waitFor(() => expect(publishButton()).toBeEnabled());
    expect(await notice()).toHaveTextContent("Couldn't tell whether this was published.");
    expect(h.publish).toHaveBeenCalledOnce();
  });

  it('does not claim it is private when that cannot be told', async () => {
    h.publish.mockImplementation(async () => {
      current = httpError(500);
      throw httpError(500);
    });
    await openAndPublish();
    const shown = await notice();
    expect(shown).toHaveTextContent("Couldn't tell whether this was published.");
    expect(shown).not.toHaveTextContent('private');
  });

  it('goes on to list a page that was made although the answer was lost', async () => {
    h.publish.mockImplementation(async () => {
      current = httpError(404);
      throw new Error('Network Error');
    });
    h.findPublished.mockResolvedValue({ publicId: 'p9', tier: 'user', scopeId: 'u1', slug: 's' });
    await openAndPublish();
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(listingCalls()[0][1]).toEqual({ publicIds: ['p9'], audience: 'members' });
  });
});

describe('published but not listed', () => {
  it.each([
    ['the request fails', httpError(500)],
    ['nothing was added', { count: 0 }],
  ])('says so when %s, and tries only the listing again', async (_name, outcome) => {
    added = outcome;
    await openAndPublish();
    expect(await notice()).toHaveTextContent('Published, but not added to Explore.');
    expect(onPublished).toHaveBeenCalledOnce();
    expect(screen.getByTestId('explore-review-dialog')).not.toHaveTextContent('Private now');
    expect(screen.queryByTestId('explore-review-more-options-btn')).toBeNull();
    expect(screen.getByTestId('explore-review-cancel-btn')).toHaveTextContent('Close');
    expect(publishButton()).toHaveTextContent('Try again');

    added = { count: 1 };
    fireEvent.click(publishButton());
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(h.publish).toHaveBeenCalledOnce();
    expect(listingCalls()).toHaveLength(2);
  });

  it('asks again when who can find it changed in between', async () => {
    added = httpError(409, 'changed', EXPLORE_AUDIENCE_CHANGED);
    await openAndPublish();
    expect(await notice()).toHaveTextContent('Who can find pages in Explore has changed.');
    await waitFor(() =>
      expect(screen.getByTestId('explore-review-facts')).toHaveTextContent('Anyone can find it in Explore')
    );
    expect(publishButton()).toBeDisabled();
    added = { count: 1 };
    fireEvent.click(checkbox());
    fireEvent.click(publishButton());
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(listingCalls()[1][1]).toEqual({ publicIds: ['p1'], audience: 'everyone' });
  });
});

it('asks to accept content that looks shortened before it can be published', async () => {
  current = { ...REVIEW, content: '<p>x</p>\n<!-- ... rest of the code remains the same ... -->' };
  open();
  await screen.findByTestId('explore-review-incomplete');
  fireEvent.click(checkbox());
  expect(publishButton()).toBeDisabled();
  fireEvent.click(screen.getByTestId('explore-review-incomplete-ack'));
  expect(publishButton()).toBeEnabled();
});
