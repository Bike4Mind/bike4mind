import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { HtmlArtifactSchema } from '@bike4mind/common';
import { getThemeConfig } from '@client/app/utils/themes';
import HtmlArtifactViewer from './HtmlArtifactViewer';

const theme = extendTheme({ ...getThemeConfig() });
const artifact = HtmlArtifactSchema.parse({
  id: 'a1',
  type: 'html',
  title: 'Launch page',
  content: '<!DOCTYPE html><html><body><h1>Hi</h1></body></html>',
  version: 1,
  metadata: {},
  createdAt: new Date(),
  updatedAt: new Date(),
});
const renderViewer = (props: Partial<React.ComponentProps<typeof HtmlArtifactViewer>>) =>
  render(
    <CssVarsProvider theme={theme}>
      <HtmlArtifactViewer artifact={artifact} {...props} />
    </CssVarsProvider>
  );

describe('HtmlArtifactViewer', () => {
  it('carries its own Preview/Code strip by default', () => {
    renderViewer({});
    expect(screen.getByTestId('html-artifact-code-tab')).toBeInTheDocument();
  });

  it('drops the strip when chromeless and still renders the page', () => {
    renderViewer({ chromeless: true });
    expect(screen.queryByTestId('html-artifact-code-tab')).not.toBeInTheDocument();
    expect(screen.getByTitle('Launch page')).toBeInTheDocument();
  });

  it.each([
    ['drops event handlers in the panel', false],
    ['hands the sandbox the markup as written for a look before publishing', true],
  ])('%s', (_name, asWritten) => {
    const content = '<!DOCTYPE html><html><body onload="start()"><button onclick="go()">Go</button></body></html>';
    renderViewer({ artifact: { ...artifact, content }, asWritten });
    const sandbox = screen.getByTitle<HTMLIFrameElement>('Launch page').contentWindow!;
    const post = vi.spyOn(sandbox, 'postMessage').mockImplementation(() => undefined);
    window.dispatchEvent(new MessageEvent('message', { source: sandbox, data: { type: 'artifact-sandbox-ready' } }));
    const sent = (post.mock.calls[0][0] as { content: string }).content;
    expect(sent.includes('onload="start()"') && sent.includes('onclick="go()"')).toBe(asWritten);
    if (asWritten) expect(sent).toBe(content);
  });

  it('refuses a fragment in the panel, and draws it for a look before publishing', () => {
    const fragment = { ...artifact, content: '<h1 onclick="go()">Hello</h1>' };
    const onError = vi.fn();
    const { unmount } = renderViewer({ artifact: fragment, onError });
    expect(onError).toHaveBeenCalledOnce();
    unmount();

    onError.mockClear();
    renderViewer({ artifact: fragment, onError, asWritten: true });
    const sandbox = screen.getByTitle<HTMLIFrameElement>('Launch page').contentWindow!;
    const post = vi.spyOn(sandbox, 'postMessage').mockImplementation(() => undefined);
    window.dispatchEvent(new MessageEvent('message', { source: sandbox, data: { type: 'artifact-sandbox-ready' } }));
    expect((post.mock.calls[0][0] as { content: string }).content).toContain(fragment.content);
    expect(onError).not.toHaveBeenCalled();
  });
});
