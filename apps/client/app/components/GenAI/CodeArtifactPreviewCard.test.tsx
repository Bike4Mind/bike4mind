import React from 'react';
import { act, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import { CodeBlockActionOutput } from '@client/app/components/common/CodeBlockActions';
import { registerCodeBlockAction, type CodeBlockActionProps } from '@client/app/utils/codeBlockActions';
import { ArtifactViewerAvailableProvider } from '@client/app/components/Session/ArtifactViewerContext';
import CodeArtifactPreviewCard from './CodeArtifactPreviewCard';

vi.mock('@client/app/hooks/useNotebookContextFiles', () => ({
  useNotebookContextFiles: () => ({ addFilesToNotebookContext: vi.fn().mockResolvedValue(true) }),
}));
vi.mock('@client/app/contexts/SessionsContext', () => ({
  useSessions: () => ({ currentSession: null, setCurrentSession: vi.fn(), currentSessionId: null }),
  useWorkBenchFiles: () => [],
}));
vi.mock('@client/app/contexts/UserSettingsContext', () => ({
  useUserSettings: () => ({ settings: { autoCollapseContent: true, maxVisibleLines: 5 } }),
}));
vi.mock('@client/app/hooks/useSelectedArtifactContentSync', () => ({
  useSelectedArtifactContentSync: vi.fn(),
}));
vi.mock('@client/app/hooks/useSessionLayout', () => ({ setSessionLayout: vi.fn() }));
vi.mock('@client/app/utils/filesAPICalls', () => ({ createFabFileOnServerWithUpload: vi.fn() }));

const appTheme = extendTheme({ ...getThemeConfig() });

const RunControl: React.FC<CodeBlockActionProps> = ({ code, language, outputSlot }) => (
  <>
    <button data-testid="code-block-run-btn" data-language={language}>
      {code}
    </button>
    <CodeBlockActionOutput outputSlot={outputSlot}>
      <span data-testid="code-block-run-output">ran</span>
    </CodeBlockActionOutput>
  </>
);

describe('CodeArtifactPreviewCard actions', () => {
  let unregister: (() => void) | undefined;
  afterEach(() => {
    act(() => unregister?.());
  });

  it('renders a registered action with the full (untruncated) code and portals its output into the card', () => {
    act(() => {
      unregister = registerCodeBlockAction({
        id: 'run',
        appliesTo: language => language === 'python',
        Control: RunControl,
      });
    });
    const code = Array.from({ length: 12 }, (_, line) => `print(${line})`).join('\n');

    render(
      <CssVarsProvider theme={appTheme}>
        <CodeArtifactPreviewCard
          data={{ title: 'script', description: '', language: 'python', code, lineCount: 12 }}
          artifactId="code-python-1"
        />
      </CssVarsProvider>
    );

    const control = screen.getByTestId('code-block-run-btn');
    expect(control.textContent).toBe(code);
    expect(control.getAttribute('data-language')).toBe('python');
    expect(screen.getByTestId('code-block-action-output').contains(screen.getByTestId('code-block-run-output'))).toBe(
      true
    );
  });
});

describe('CodeArtifactPreviewCard show-more label', () => {
  const renderWithLines = (lineCount: number) => {
    const code = Array.from({ length: lineCount }, (_, line) => `x = ${line}`).join('\n');
    render(
      <CssVarsProvider theme={appTheme}>
        <CodeArtifactPreviewCard
          data={{ title: 'script', description: '', language: 'python', code, lineCount }}
          artifactId={`code-python-${lineCount}`}
        />
      </CssVarsProvider>
    );
    return screen.getByTestId('code-artifact-show-more-btn');
  };

  it('says "line" when exactly one line is hidden', () => {
    expect(renderWithLines(6).textContent).toBe('Show 1 more line');
  });

  it('says "lines" when several are hidden', () => {
    expect(renderWithLines(8).textContent).toBe('Show 3 more lines');
  });
});

describe('CodeArtifactPreviewCard without a viewer host', () => {
  const card = (
    <CssVarsProvider theme={appTheme}>
      <CodeArtifactPreviewCard
        data={{ title: 'script', description: '', language: 'python', code: 'x = 1', lineCount: 1 }}
        artifactId="code-python-viewer"
      />
    </CssVarsProvider>
  );

  it('offers the full viewer where the page has one', () => {
    render(card);
    expect(screen.getByTestId('code-artifact-expand-btn')).toBeTruthy();
  });

  it('hides the full-viewer button where the page has none', () => {
    render(<ArtifactViewerAvailableProvider available={false}>{card}</ArtifactViewerAvailableProvider>);
    expect(screen.queryByTestId('code-artifact-expand-btn')).toBeNull();
  });
});
