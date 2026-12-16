// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hostChat } from '../../../host/hostChat';
import { DIRECT_PANEL_WIDTH, DirectPanel } from './DirectPanel';

vi.mock('../../../host/hostChat', () => ({
  hostChat: { respondToApproval: vi.fn(), continueTurn: vi.fn(), stopReply: vi.fn() },
}));
const running = vi.hoisted(() => ({ inFlight: false }));
vi.mock('../../../host/sessionCapabilities', () => ({ useHostSessionCapabilities: () => ({ attachments: false }) }));
vi.mock('../../../host/sessionHost', () => ({ useSessionHost: () => 'local' }));
vi.mock('../../MessageThread', () => ({ MessageThread: () => <div data-testid="fake-thread" /> }));
vi.mock('../../orchestrator/AgentPeekDrawer', () => ({
  ReplyBox: ({
    actionButton,
    stopTurn,
  }: {
    actionButton: React.ReactNode;
    stopTurn: { streaming: boolean; stop(): void };
  }) => (
    <div data-testid="fake-reply">
      {actionButton}
      <button data-testid="fake-esc" data-streaming={String(stopTurn.streaming)} onClick={stopTurn.stop} />
    </div>
  ),
  useSessionMessages: () => ({ messages: [], loadError: null, inFlight: running.inFlight }),
}));

window.matchMedia ??= ((query: string) => ({
  matches: false,
  media: query,
  onchange: null,
  addListener: () => {},
  removeListener: () => {},
  addEventListener: () => {},
  removeEventListener: () => {},
  dispatchEvent: () => false,
})) as typeof window.matchMedia;

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

describe('DirectPanel', () => {
  it('is wider than before, keeps the editor room, and shows the director icon', async () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () =>
      root?.render(
        <CssVarsProvider>
          <DirectPanel
            sessionId="s1"
            onRunningChange={() => undefined}
            onProductionChanged={() => undefined}
            onClose={() => undefined}
          />
        </CssVarsProvider>
      )
    );
    expect(DIRECT_PANEL_WIDTH).toBe('clamp(440px, 38vw, 560px)');
    expect(document.querySelector('[data-testid="studio-production-direct-panel"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="studio-production-direct-icon"] svg')).not.toBeNull();
  });

  const renderPanel = async () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () =>
      root?.render(
        <CssVarsProvider>
          <DirectPanel
            sessionId="s1"
            onRunningChange={() => undefined}
            onProductionChanged={() => undefined}
            onClose={() => undefined}
          />
        </CssVarsProvider>
      )
    );
  };

  it('shows no Stop button while idle', async () => {
    running.inFlight = false;
    await renderPanel();
    expect(document.querySelector('[data-testid="studio-production-direct-stop-btn"]')).toBeNull();
  });

  it('stops the turn from the Stop button and from the Escape handler while running', async () => {
    running.inFlight = true;
    vi.mocked(hostChat.stopReply).mockClear();
    await renderPanel();
    const button = document.querySelector<HTMLElement>('[data-testid="studio-production-direct-stop-btn"]');
    expect(button).not.toBeNull();
    await act(async () => button?.click());
    expect(hostChat.stopReply).toHaveBeenCalledWith('s1');
    const esc = document.querySelector<HTMLElement>('[data-testid="fake-esc"]');
    expect(esc?.dataset.streaming).toBe('true');
    await act(async () => esc?.click());
    expect(hostChat.stopReply).toHaveBeenCalledTimes(2);
    running.inFlight = false;
  });
});
