// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import type { ChatApprovalAnswer, ChatToolApproval, ChatToolCall } from '@shared/chat';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToolCallList } from './ToolCallList';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
window.matchMedia = (query => ({
  matches: false,
  media: query,
  onchange: null,
  addListener: () => {},
  removeListener: () => {},
  addEventListener: () => {},
  removeEventListener: () => {},
  dispatchEvent: () => false,
})) as typeof window.matchMedia;

const LAUNCH = { directory: '/work/app', command: 'pnpm dev' };
const decidedAt = '2026-12-15T00:00:00.000Z';

const card = (overrides: Partial<ChatToolCall> = {}): ChatToolCall => ({
  id: 'call-1',
  name: 'app_launch',
  input: { command: 'pnpm dev' },
  status: 'awaiting-approval',
  approvalId: 'approval-1',
  approvalDetail: '$ pnpm dev\n\nin /work/app',
  approvalOnceOnly: true,
  approvalLaunch: LAUNCH,
  ...overrides,
});

const settled = (approval: ChatToolApproval): ChatToolCall => ({
  id: 'call-1',
  name: 'app_launch',
  input: { command: 'pnpm dev' },
  status: 'done',
  approval,
});

describe('ToolCallList remembered app launches', () => {
  let container: HTMLDivElement;
  let root: Root;
  let forgetLaunch: ReturnType<typeof vi.fn>;
  let respond: ReturnType<typeof vi.fn<(approvalId: string, answer: ChatApprovalAnswer) => void>>;

  beforeEach(() => {
    forgetLaunch = vi.fn().mockResolvedValue({});
    respond = vi.fn();
    vi.stubGlobal('b4m', { permissions: { forgetLaunch } });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  const render = (calls: ChatToolCall[]) =>
    act(() =>
      root.render(
        <CssVarsProvider>
          <ToolCallList calls={calls} onRespond={respond} />
        </CssVarsProvider>
      )
    );
  const find = (testId: string) => container.querySelector<HTMLElement>(`[data-testid="${testId}"]`);

  describe('the approval card', () => {
    it('offers "Allow in this project" between Allow once and Deny, with its hint', () => {
      render([card()]);

      const order = [...container.querySelectorAll<HTMLElement>('button')]
        .map(button => button.dataset.testid)
        .filter(id => ['chat-tool-approve-once', 'chat-tool-approve-launch', 'chat-tool-deny'].includes(id ?? ''));
      expect(order).toEqual(['chat-tool-approve-once', 'chat-tool-approve-launch', 'chat-tool-deny']);
      expect(find('chat-tool-approve-launch')?.getAttribute('aria-label')).toBe('Allow in this project');
      expect(find('chat-tool-approve-launch-hint')?.textContent).toBe(
        "Remembers this exact command for this project only. A different command or project asks again. The agent can still change the project's code that this command starts."
      );
    });

    it('answers once and asks main to remember the launch', () => {
      render([card()]);

      act(() => find('chat-tool-approve-launch')?.click());

      expect(respond).toHaveBeenCalledWith('approval-1', { decision: 'once', rememberLaunch: true });
    });

    it('keeps Allow once a plain once', () => {
      render([card()]);

      act(() => find('chat-tool-approve-once')?.click());

      expect(respond).toHaveBeenCalledWith('approval-1', { decision: 'once' });
    });

    it('draws neither the button nor the hint on a card that cannot remember a launch', () => {
      render([card({ approvalLaunch: undefined })]);

      expect(find('chat-tool-approve-launch')).toBeNull();
      expect(find('chat-tool-approve-launch-hint')).toBeNull();
    });
  });

  describe('the remembered chip', () => {
    it.each([
      ['one the user just allowed for the project', { kind: 'user', answer: 'once', launch: LAUNCH } as const],
      ['one remembered from an earlier run', { kind: 'remembered-launch', ...LAUNCH } as const],
    ])('shows on %s', (_label, decidedBy) => {
      render([settled({ outcome: 'allowed', decidedBy, asked: true, decidedAt })]);

      expect(find('tool-call-launch-remembered')?.textContent).toContain('Remembered for this project');
      expect(find('tool-call-launch-ask-again')).not.toBeNull();
    });

    it('is absent for a launch allowed once and not remembered', () => {
      render([settled({ outcome: 'allowed', decidedBy: { kind: 'user', answer: 'once' }, asked: true, decidedAt })]);

      expect(find('tool-call-launch-remembered')).toBeNull();
    });

    it('is absent for a launch the user declined', () => {
      render([settled({ outcome: 'denied', decidedBy: { kind: 'user', answer: 'deny' }, asked: true, decidedAt })]);

      expect(find('tool-call-launch-remembered')).toBeNull();
    });

    it('"Ask again" forgets the launch and says it will ask again', async () => {
      render([
        settled({ outcome: 'allowed', decidedBy: { kind: 'remembered-launch', ...LAUNCH }, asked: false, decidedAt }),
      ]);

      await act(async () => find('tool-call-launch-ask-again')?.click());

      expect(forgetLaunch).toHaveBeenCalledWith(LAUNCH);
      expect(find('tool-call-launch-remembered')?.textContent).toContain('Will ask again');
      expect(find('tool-call-launch-ask-again')).toBeNull();
    });

    it('keeps the chip and says so when forgetting fails', async () => {
      forgetLaunch.mockRejectedValueOnce(new Error('nope'));
      render([
        settled({ outcome: 'allowed', decidedBy: { kind: 'remembered-launch', ...LAUNCH }, asked: false, decidedAt }),
      ]);

      await act(async () => find('tool-call-launch-ask-again')?.click());

      expect(find('tool-call-launch-remembered')?.textContent).toContain('Remembered for this project');
      expect(container.querySelector('[role="alert"]')).not.toBeNull();
    });
  });
});
