// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import type { ExploreSuggestionReview } from '@bike4mind/common';
import { getThemeConfig } from '@client/app/utils/themes';

const h = vi.hoisted(() => ({ viewerProps: vi.fn() }));
vi.mock('@client/app/hooks/data/settings', () => ({ useExperimentalFeatureSettings: () => ({ data: [] }) }));
vi.mock('next/dynamic', () => ({
  default: () => (props: object) => {
    h.viewerProps(props);
    return <div data-testid="html-viewer" />;
  },
}));

import { ExploreReviewPreview, PREVIEW_TIMEOUT_MS, REACT_DRAW_GRACE_MS } from './ExploreReviewPreview';

const theme = extendTheme({ ...getThemeConfig() });
const REVIEW: ExploreSuggestionReview = {
  artifactId: 'a1',
  type: 'react',
  title: 'Launch tracker',
  version: 4,
  content: 'export default () => <p>v4</p>',
  dependencies: ['react'],
  files: { chart: 'export default 1' },
  audience: 'members',
};
const onReady = vi.fn();
const onError = vi.fn();
const preview = (props: { review?: ExploreSuggestionReview; ready?: boolean } = {}) => (
  <CssVarsProvider theme={theme}>
    <ExploreReviewPreview review={REVIEW} ready={false} onReady={onReady} onError={onError} {...props} />
  </CssVarsProvider>
);
/** Speaks as the sandbox would, or as another window. */
const say = (data: object, source: MessageEventSource | null = sandbox()) =>
  act(() => void window.dispatchEvent(new MessageEvent('message', { source, data })));
const sandbox = () => screen.getByTitle<HTMLIFrameElement>('Launch tracker').contentWindow;
const wait = (ms: number) => act(() => void vi.advanceTimersByTime(ms));

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('a React artifact', () => {
  it('runs exactly what would be published, and counts as seen once it has drawn', () => {
    render(preview());
    const post = vi.spyOn(sandbox()!, 'postMessage').mockImplementation(() => undefined);
    say({ type: 'react-sandbox-ready' });
    expect(post).toHaveBeenCalledWith(
      expect.objectContaining({ code: REVIEW.content, files: REVIEW.files, dependencies: ['react'] }),
      '*'
    );
    say({ type: 'react-sandbox-height', height: 200 }, window);
    expect(onReady).not.toHaveBeenCalled();
    say({ type: 'react-sandbox-height', height: 200 });
    expect(onReady).toHaveBeenCalled();
  });

  it('fails when the app breaks, even after it was handed over', () => {
    render(preview());
    say({ type: 'react-sandbox-ready' });
    say({ type: 'react-sandbox-error', message: 'boom' });
    expect(onError).toHaveBeenCalled();
    wait(REACT_DRAW_GRACE_MS);
    expect(onReady).not.toHaveBeenCalled();
  });

  it('counts an app that never reports a height as seen after a moment without an error', () => {
    render(preview());
    say({ type: 'react-sandbox-ready' });
    wait(REACT_DRAW_GRACE_MS - 1);
    expect(onReady).not.toHaveBeenCalled();
    wait(1);
    expect(onReady).toHaveBeenCalled();
  });
});

it('shows an HTML artifact as written', () => {
  render(preview({ review: { ...REVIEW, type: 'html', content: '<p>v4</p>' } }));
  expect(h.viewerProps).toHaveBeenCalledWith(
    expect.objectContaining({
      asWritten: true,
      chromeless: true,
      artifact: expect.objectContaining({ content: '<p>v4</p>', version: 4 }),
    })
  );
});

it('fails when the sandbox never answers, but not once it is ready', () => {
  const { rerender } = render(preview());
  expect(screen.getByRole('status', { name: 'Loading the preview' })).toBeInTheDocument();
  wait(PREVIEW_TIMEOUT_MS - 1);
  expect(onError).not.toHaveBeenCalled();
  rerender(preview({ ready: true }));
  wait(PREVIEW_TIMEOUT_MS);
  expect(onError).not.toHaveBeenCalled();
  expect(screen.queryByRole('status')).toBeNull();
  rerender(preview());
  wait(PREVIEW_TIMEOUT_MS);
  expect(onError).toHaveBeenCalled();
});
