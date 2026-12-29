// @vitest-environment jsdom
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ExploreSuggestionReview } from '@bike4mind/common';
import { useUser } from '@client/app/contexts/UserContext';
import type { usePublishShare } from '@client/app/hooks/usePublishShare';

type ShareInput = Parameters<ReturnType<typeof usePublishShare>['publishAndShare']>[0];
const h = vi.hoisted(() => ({
  post: vi.fn(),
  log: vi.fn(),
  wiring: vi.fn(),
  publish: vi.fn(),
  share: vi.fn(),
  invalidateLive: vi.fn(),
  invalidateExplore: vi.fn(),
  team: undefined as { id: string; name: string } | undefined,
}));
vi.mock('@/app/contexts/ApiContext', () => ({ api: { get: vi.fn(), post: h.post } }));
vi.mock('@client/app/hooks/data/analytics', () => ({ useLogEvent: () => ({ mutate: h.log }) }));
vi.mock('@client/app/hooks/data/explore', () => ({ useInvalidateExplorePages: () => h.invalidateExplore }));
vi.mock('@client/app/components/artifacts/library/ArtifactManageAccessModal', () => ({
  useInvalidateArtifactLiveState: () => h.invalidateLive,
}));
vi.mock('@client/app/hooks/useTeamOrg', () => ({ useTeamOrg: () => h.team }));
vi.mock('@client/app/hooks/usePublishShare', () => ({
  usePublishShare: () => ({ publishAndShare: h.share, modal: null }),
}));
vi.mock('@client/app/utils/publishApi', () => ({ buildArtifactPublishWiring: h.wiring }));
vi.mock('./ExploreReviewDialog', () => ({
  ExploreReviewDialog: (props: { onPublished: () => void; onMoreOptions: (review: unknown) => void }) => (
    <>
      <button onClick={props.onPublished}>published</button>
      <button onClick={() => props.onMoreOptions(REVIEW)}>more</button>
    </>
  ),
}));

import { ExploreReview } from './ExploreReview';

const REVIEW: ExploreSuggestionReview = {
  artifactId: 'a1',
  type: 'react',
  title: 'Launch tracker',
  version: 4,
  content: 'v4',
  dependencies: [],
  files: { chart: 'v4 chart' },
  audience: 'members',
};
const onClose = vi.fn();
const open = () =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ExploreReview artifactId="a1" title="Launch tracker" surface="explore" onClose={onClose} />
    </QueryClientProvider>
  );
const COUNTED = ['/api/explore/suggestions/a1', { action: 'published' }];
const press = (name: string) => act(async () => void fireEvent.click(screen.getByRole('button', { name })));

beforeEach(() => {
  vi.clearAllMocks();
  h.team = undefined;
  h.post.mockResolvedValue({});
  h.publish.mockResolvedValue({ publicId: 'p1' });
  h.wiring.mockReturnValue({ publish: h.publish, incompleteWarning: 'shortened' });
  useUser.setState({ currentUser: { id: 'u1' } as never });
});

it('counts being opened once, without naming the artifact', () => {
  open();
  expect(h.log.mock.calls).toEqual([[{ type: 'Explore Suggestion Reviewed', metadata: { surface: 'explore' } }]]);
});

it('counts a publish and reloads what shows it', async () => {
  open();
  await press('published');
  expect(h.post.mock.calls).toEqual([COUNTED]);
  expect(h.invalidateLive).toHaveBeenCalledWith('a1');
  expect(h.invalidateExplore).toHaveBeenCalled();
});

it('counts one artifact once when it is published and then listed on a retry', async () => {
  open();
  await press('published');
  await press('published');
  expect(h.post.mock.calls).toEqual([COUNTED]);
  expect(h.invalidateLive).toHaveBeenCalledTimes(2);
});

describe('more publishing options', () => {
  const shared = () => h.share.mock.calls[0][0] as ShareInput;

  it('publishes the previewed version and its files, and counts it once it is out', async () => {
    open();
    await press('more');
    expect(screen.queryByRole('button', { name: 'more' })).toBeNull();
    expect(h.wiring).toHaveBeenCalledExactlyOnceWith({
      artifactId: 'a1',
      type: 'react',
      content: 'v4',
      title: 'Launch tracker',
      userId: 'u1',
      orgId: undefined,
      reactFiles: { chart: 'v4 chart' },
    });
    expect(shared()).toMatchObject({ title: 'Launch tracker', incompleteWarning: 'shortened' });
    expect(shared()).not.toHaveProperty('orgOption');
    expect(h.post).not.toHaveBeenCalled();

    await act(async () => expect(await shared().publish('public')).toEqual({ publicId: 'p1' }));
    expect(h.publish.mock.calls[0][0]).toBe('public');
    expect(h.post.mock.calls).toEqual([COUNTED]);
  });

  it('counts once when it is published again from that dialog', async () => {
    open();
    await press('more');
    await act(async () => void (await shared().publish('public')));
    await act(async () => void (await shared().publish('private')));
    expect(h.publish).toHaveBeenCalledTimes(2);
    expect(h.post.mock.calls).toEqual([COUNTED]);
  });

  it('counts nothing when that publish fails', async () => {
    h.publish.mockRejectedValue(new Error('no'));
    open();
    await press('more');
    await expect(shared().publish('public')).rejects.toThrow('no');
    expect(h.post).not.toHaveBeenCalled();
  });

  it('offers the team of the active organization', async () => {
    h.team = { id: 'o1', name: 'Acme' };
    open();
    await press('more');
    expect(h.wiring).toHaveBeenCalledWith(expect.objectContaining({ orgId: 'o1' }));
    expect(shared().orgOption).toEqual({ label: 'Team', hint: 'Members of Acme' });
  });

  it('closes the review with the dialog', async () => {
    open();
    await press('more');
    act(() => shared().onClose?.());
    expect(onClose).toHaveBeenCalledOnce();
  });
});
