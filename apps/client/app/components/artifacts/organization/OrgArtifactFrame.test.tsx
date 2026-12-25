// @vitest-environment jsdom
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import { OrgArtifactFrame } from './OrgArtifactFrame';

const h = vi.hoisted(() => ({ openInNewTab: vi.fn() }));
vi.mock('@client/app/utils/externalLinks', () => ({ openInNewTab: h.openInNewTab }));

const appTheme = extendTheme({ ...getThemeConfig() });
const PICTURE = 'data:image/png;base64,AAAA';
const CONTENT = {
  html: [
    `<img data-b4m-image="0" src="${PICTURE}" alt="Chart">`,
    '<img data-b4m-image="1" src="https://elsewhere.example/x.png">',
  ].join(''),
  links: ['https://example.com/a', 'mailto:someone@example.com', 'javascript:alert(1)', '/relative'],
};

const renderFrame = () => {
  const withDocument = (document: typeof CONTENT) => (
    <CssVarsProvider theme={appTheme}>
      <OrgArtifactFrame title="Plan" document={document} />
    </CssVarsProvider>
  );
  const { rerender } = render(withDocument(CONTENT));
  const frame = screen.getByTestId<HTMLIFrameElement>('org-artifact-frame');
  const frameWindow = frame.contentWindow as Window;
  const post = vi.spyOn(frameWindow, 'postMessage').mockImplementation(() => undefined);
  const send = (data: unknown, source: Window = frameWindow) =>
    act(() => {
      window.dispatchEvent(new MessageEvent('message', { data, source }));
    });
  return { frame, post, send, show: (document: typeof CONTENT) => rerender(withDocument(document)) };
};
const click = (target: string, index: number) => ({ type: 'b4m-org-artifact-click', target, index });

describe('OrgArtifactFrame', () => {
  beforeEach(() => h.openInNewTab.mockReset());

  it('stays locked: scripts only, never the same origin', () => {
    const { frame } = renderFrame();
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
    expect(frame.getAttribute('src')).toBe('/api/org-artifact-sandbox');
  });

  it('hands over the page only after its own frame asks', () => {
    const { post, send } = renderFrame();
    send({ type: 'b4m-org-artifact-ready' }, window);
    expect(post).not.toHaveBeenCalled();
    send({ type: 'b4m-org-artifact-ready' });
    expect(post).toHaveBeenCalledWith({ type: 'b4m-org-artifact-document', html: CONTENT.html }, '*');
  });

  it('hands over a newer page, and the same one again when the frame reloads', () => {
    const { post, send, show } = renderFrame();
    send({ type: 'b4m-org-artifact-ready' });
    show({ html: '<p>Newer</p>', links: [] });
    send({ type: 'b4m-org-artifact-ready' });
    const newer = [{ type: 'b4m-org-artifact-document', html: '<p>Newer</p>' }, '*'];
    expect(post.mock.calls.slice(1)).toEqual([newer, newer]);
  });

  it('opens web and email links by number, and nothing else', () => {
    const { send } = renderFrame();
    [0, 1, 2, 3, 99, -1].forEach(index => send(click('link', index)));
    expect(h.openInNewTab.mock.calls).toEqual([['https://example.com/a'], ['mailto:someone@example.com']]);
  });

  it('ignores clicks reported by any other window', () => {
    const { send } = renderFrame();
    send(click('link', 0), window);
    expect(h.openInNewTab).not.toHaveBeenCalled();
  });

  it('enlarges an included image and closes on Escape', async () => {
    const { send } = renderFrame();
    send(click('image', 0));
    expect(await screen.findByRole('img', { name: 'Chart' })).toHaveAttribute('src', PICTURE);
    fireEvent.keyDown(screen.getByTestId('org-artifact-image-dialog'), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('org-artifact-image-dialog')).not.toBeInTheDocument());
  });

  it('never loads an image from another site', () => {
    const { send } = renderFrame();
    send(click('image', 1));
    expect(screen.queryByTestId('org-artifact-image-dialog')).not.toBeInTheDocument();
  });
});
