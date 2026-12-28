// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, act, cleanup, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';

const appTheme = extendTheme({ ...getThemeConfig() });

const h = vi.hoisted(() => ({
  file: { fileName: 'notes.md', mimeType: 'text/markdown', fileSize: 10 },
  copyToClipboard: vi.fn().mockResolvedValue(true),
}));

vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('@client/app/contexts/ApiContext', () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn() } }));

vi.mock('@client/app/contexts/SessionsContext', () => ({
  useWorkBenchStore: (selector: (state: { sessionStates: Record<string, { hydrated: boolean }> }) => unknown) =>
    selector({ sessionStates: {} }),
  useSessions: () => ({ currentSession: { id: 'session-A' }, currentSessionId: 'session-A' }),
  useWorkBenchFiles: () => [{ id: 'file-1', fileUrl: 'https://f.test/n', ...h.file }],
  useSystemPromptFiles: () => ({ systemFiles: [] }),
  useWorkBenchActions: () => ({ setWorkBenchFiles: vi.fn() }),
}));
vi.mock('@client/app/hooks/useMessageFiles', () => ({ useMessageFiles: () => [] }));
vi.mock('@client/app/contexts/WebsocketContext', () => ({
  useWebsocket: () => ({ subscribeToAction: () => () => {} }),
}));
vi.mock('@client/app/contexts/LLMContext', () => ({
  useLLM: (selector: (s: { model: string }) => unknown) => selector({ model: 'test-model' }),
}));
vi.mock('@client/app/contexts/UserContext', () => ({
  useUser: (selector: (s: { currentUser: { id: string; organizationId: string } }) => unknown) =>
    selector({ currentUser: { id: 'user-1', organizationId: 'org-1' } }),
}));
vi.mock('@client/app/components/Credits/AccountSelector', () => ({ useSelectedAccount: () => null }));
vi.mock('@client/app/hooks/usePublishShare', () => ({
  usePublishShare: () => ({ publishAndShare: vi.fn(), modal: null }),
}));
vi.mock('@client/app/hooks/useAdminTools', () => ({ useAdminTools: () => ({ canUseAdminTools: false }) }));
vi.mock('@client/app/hooks/data/artifacts', () => ({ useArtifact: () => ({ data: undefined }) }));
vi.mock('@client/app/hooks/useArtifactPersistence', () => ({ useArtifactPersistence: () => ({ isPersisted: false }) }));
vi.mock('@client/app/utils/fabFileUtils', () => ({ getContentFromFabfile: vi.fn().mockResolvedValue('# Notes') }));
vi.mock('@client/app/utils/filesAPICalls', () => ({
  getFabFileByIdFromServer: vi.fn().mockResolvedValue({ id: 'file-1', fileUrl: 'https://f.test/n' }),
}));

vi.mock('./EditFileDialog', () => ({ default: () => null }));
vi.mock('./DiffPreview', () => ({ default: () => null }));

vi.mock('next/dynamic', () => ({ default: () => () => null }));
vi.mock('react-syntax-highlighter', () => ({ Prism: () => null }));
vi.mock('react-syntax-highlighter/dist/esm/styles/prism', () => ({ oneDark: {} }));
vi.mock('@client/app/components/ProfileModal/ContentPreviewModal', () => ({ default: () => null }));
vi.mock('./TextViewer', () => ({ default: () => null }));
vi.mock('./MarkdownViewer', () => ({ default: () => null, UnmarkedCitedPassage: () => null }));
vi.mock('./DOCXViewer', () => ({ default: () => null }));
vi.mock('./CSVViewer', () => ({ default: () => null }));
vi.mock('./JSONViewer', () => ({ default: () => null }));
vi.mock('./XLSXViewer', () => ({ default: () => null }));
vi.mock('../Charts/MermaidChart', () => ({ default: () => null }));
vi.mock('../Charts/RechartsRenderer', () => ({ default: () => null }));
vi.mock('../Chess/ChessBoard', () => ({ default: () => null }));
vi.mock('../Chess/InteractiveChessBoard', () => ({ default: () => null }));
// The real menu's trigger is a bare Joy IconButton inside the action group; a stand-in keeps that shape
// without its import chain.
vi.mock('../common/DownloadMenu', async () => {
  const { IconButton } = await import('@mui/joy');
  return {
    default: () => (
      <IconButton size="sm" aria-label="Download">
        D
      </IconButton>
    ),
    downloadFile: vi.fn(),
    copyToClipboard: h.copyToClipboard,
  };
});

import KnowledgeViewer, { setKnowledgeViewer } from './KnowledgeViewer';
import useSessionLayout from '@client/app/hooks/useSessionLayout';
import { applyTextSize } from '@client/app/utils/textSize';

// jsdom computes no layout, so these pin the CSS the toolbar relies on. In Chromium at 150% text
// (48px icon buttons) main's grid squeezed the controls column of a viewer 240-430px wide until
// Edit with AI, Copy and Download sat 1px apart and the layout buttons ran past the frame.
const renderViewer = async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <CssVarsProvider theme={appTheme}>
      <QueryClientProvider client={client}>
        <KnowledgeViewer />
      </QueryClientProvider>
    </CssVarsProvider>
  );
  await act(async () => {});
};

const toolbarParts = () => {
  const selectWrapper = document.querySelector('.knowledge-viewer-select')!.parentElement!;
  const controls = screen.getByTestId('toggle-line-numbers').parentElement!;
  return {
    row: selectWrapper.parentElement!,
    selectWrapper,
    controls,
    groups: [
      document.querySelector<HTMLElement>('.knowledge-viewer-layout-controls')!,
      document.querySelector<HTMLElement>('.knowledge-viewer-action-buttons')!,
    ],
  };
};

const styleOf = <K extends keyof CSSStyleDeclaration>(element: Element, keys: K[]) => {
  const style = getComputedStyle(element);
  return Object.fromEntries(keys.map(key => [key, style[key]]));
};

const stubPhone = (phone: boolean) => {
  const matchMedia = window.matchMedia;
  const phoneQuery = appTheme.breakpoints.down('sm').replace(/^@media\s*/, '');
  vi.stubGlobal('matchMedia', (query: string) => ({
    ...matchMedia(query),
    matches: phone && query === phoneQuery,
  }));
};

describe('KnowledgeViewer toolbar at 150% text', () => {
  beforeEach(() => {
    applyTextSize(150);
    vi.stubGlobal('innerWidth', 1280);
    vi.stubGlobal('innerHeight', 800);
    setKnowledgeViewer({ selectedTabIndex: 0, showLineNumbers: false });
    useSessionLayout.setState({
      layout: 'vertical',
      recentArtifacts: [],
      artifactData: undefined,
      selectedArtifactId: undefined,
      previewFile: null,
    });
  });

  afterEach(() => {
    cleanup();
    applyTextSize(100);
    vi.unstubAllGlobals();
  });

  it('wraps the controls below the selector instead of squeezing them beside it', async () => {
    stubPhone(false);
    await renderViewer();
    const { row, selectWrapper, controls } = toolbarParts();

    expect(styleOf(row, ['display', 'flexWrap', 'containerType'])).toEqual({
      display: 'flex',
      flexWrap: 'wrap',
      containerType: 'inline-size',
    });
    expect(getComputedStyle(selectWrapper).flex).toBe('1 1 160px');
    expect(
      styleOf(controls, ['flexGrow', 'flexBasis', 'minWidth', 'maxWidth', 'marginLeft', 'flexWrap', 'justifyContent'])
    ).toEqual({
      flexGrow: '1000000',
      flexBasis: '0px',
      minWidth: 'min-content',
      maxWidth: 'max-content',
      marginLeft: 'auto',
      flexWrap: 'wrap',
      justifyContent: 'flex-end',
    });
  });

  it('keeps every button group as wide as its buttons, wrapping one only when it outgrows the toolbar', async () => {
    stubPhone(false);
    await renderViewer();
    const { controls, groups } = toolbarParts();

    for (const group of groups) {
      expect(group.parentElement).toBe(controls);
      expect(styleOf(group, ['flexWrap', 'width', 'maxWidth'])).toEqual({
        flexWrap: 'wrap',
        width: 'max-content',
        maxWidth: '100cqi',
      });
    }
    const actions = groups[1];
    for (const button of [
      screen.getByRole('button', { name: 'Edit with AI' }),
      screen.getByRole('button', { name: 'Copy content' }),
      screen.getByRole('button', { name: 'Download' }),
    ]) {
      expect(actions).toContainElement(button);
      expect(getComputedStyle(button).position).not.toBe('absolute');
    }
  });

  it('puts the controls on their own left-aligned row on a phone', async () => {
    stubPhone(true);
    await renderViewer();
    const { row, selectWrapper, controls } = toolbarParts();

    expect(styleOf(row, ['display', 'flexWrap'])).toEqual({ display: 'flex', flexWrap: 'wrap' });
    expect(getComputedStyle(selectWrapper).flex).toBe('1 1 100%');
    expect(styleOf(controls, ['marginLeft', 'justifyContent'])).toEqual({
      marginLeft: '0px',
      justifyContent: 'flex-start',
    });
  });
});
