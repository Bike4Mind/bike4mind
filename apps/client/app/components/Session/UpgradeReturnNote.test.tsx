import { act, fireEvent, render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IChatHistoryItem, ModelInfo } from '@bike4mind/common';
import { getThemeConfig } from '@client/app/utils/themes';

const h = vi.hoisted(() => ({
  userId: 'u1',
  entitlements: ['plan:paid'] as string[],
  invalidate: vi.fn(),
  select: vi.fn(),
  save: vi.fn(),
  sendPrompt: vi.fn(),
}));
vi.mock('@tanstack/react-query', () => ({ useQueryClient: () => ({ invalidateQueries: h.invalidate }) }));
vi.mock('@client/app/contexts/LLMContext', () => ({ useLLM: { getState: () => ({ selectSessionModel: h.select }) } }));
vi.mock('@client/app/contexts/UserContext', () => ({
  useUser: Object.assign((selector: (s: unknown) => unknown) => selector({ currentUser: { id: h.userId } }), {
    getState: () => ({ currentUser: { id: h.userId } }),
  }),
}));
vi.mock('@client/app/hooks/data/entitlements', () => ({ useEntitlements: () => ({ data: h.entitlements }) }));
vi.mock('@client/app/hooks/data/useModelInfo', () => ({ MODEL_CATALOG_QUERY_KEY: ['llm', 'models'] }));
vi.mock('@client/app/hooks/useChatActions', () => ({
  default: (selector: (s: unknown) => unknown) => selector({ sendPrompt: h.sendPrompt }),
}));
vi.mock('@client/app/utils/sessionsAPICalls', () => ({ updateSessionToServer: h.save }));
vi.mock('./SessionCreditsButtons', () => ({ SECONDARY_CREDIT_BUTTON_PROPS: {} }));

import { useChatInput } from '@client/app/hooks/useChatInput';
import { useUpgradeReturnNote } from '@client/app/stores/useUpgradeReturnNote';
import { PLAN_POLL_LIMIT_MS, PLAN_POLL_MS, rerunnablePrompt, UpgradeReturnNote } from './UpgradeReturnNote';

const appTheme = extendTheme({ ...getThemeConfig() });
const OPUS = { id: 'opus', name: 'Opus', type: 'text' } as unknown as ModelInfo;
const turn = (over: Partial<IChatHistoryItem> = {}): IChatHistoryItem => ({
  id: 'q1',
  sessionId: 'chat-1',
  type: 'message',
  timestamp: new Date('2026-01-01T00:00:00Z'),
  prompt: 'Why is the sky blue?',
  reply: 'Scattering.',
  promptMeta: { session: { userId: 'u1' } } as IChatHistoryItem['promptMeta'],
  ...over,
});

type Props = React.ComponentProps<typeof UpgradeReturnNote>;
const ui = (over: Partial<Props> = {}) => (
  <CssVarsProvider theme={appTheme}>
    <UpgradeReturnNote
      sessionId="chat-1"
      sessionReady
      selectedModelId="haiku"
      accessibleModels={[OPUS]}
      models={[OPUS]}
      history={[turn()]}
      canSwitchModel
      canSend
      {...over}
    />
  </CssVarsProvider>
);
const start = (sessionId: string | null = 'chat-1') =>
  useUpgradeReturnNote
    .getState()
    .start(
      { userId: 'u1', model: { id: 'opus', name: 'Opus', sessionId }, checkoutSessionId: 'cs_test_1' },
      { planName: 'Professional', credits: 50_000 }
    );
const text = () => screen.getByTestId('upgrade-return-note').textContent;

describe('UpgradeReturnNote', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    h.userId = 'u1';
    h.entitlements = ['plan:paid'];
    h.save.mockResolvedValue(undefined);
    h.sendPrompt.mockResolvedValue(true);
    useUpgradeReturnNote.getState().clear();
    useChatInput.setState({ chatInputValue: '' });
  });
  afterEach(() => vi.useRealTimers());

  it('renders nothing without a finished upgrade, or for another user', () => {
    const { rerender } = render(ui());
    expect(screen.queryByTestId('upgrade-return-note')).toBeNull();

    h.userId = 'u2';
    act(() => start());
    rerender(ui());
    expect(screen.queryByTestId('upgrade-return-note')).toBeNull();
  });

  it('moves the chat to the clicked model once and saves it', () => {
    start();
    const { rerender } = render(ui());
    act(() => void vi.runOnlyPendingTimers());

    expect(h.select).toHaveBeenCalledExactlyOnceWith('opus', OPUS);
    expect(h.save).toHaveBeenCalledExactlyOnceWith({ id: 'chat-1', lastUsedModel: 'opus' });

    rerender(ui({ selectedModelId: 'opus' }));
    expect(text()).toContain("You're on Professional");
    expect(text()).toContain('50,000 credits included. This chat now uses Opus.');

    // A model picked afterwards is the user's choice.
    rerender(ui({ selectedModelId: 'haiku' }));
    act(() => void vi.runOnlyPendingTimers());
    expect(h.select).toHaveBeenCalledOnce();
    expect(screen.queryByTestId('upgrade-return-rerun')).toBeNull();
  });

  it.each([
    ['another chat', { sessionId: 'chat-2' }],
    ['a chat that has not loaded', { sessionReady: false }],
    ['a chat whose model is locked', { canSwitchModel: false }],
    ['a model that is still locked', { accessibleModels: [] }],
  ] as [string, Partial<Props>][])('does not switch %s', (_label, over) => {
    start();
    render(ui(over));
    act(() => void vi.advanceTimersByTime(1));

    expect(h.select).not.toHaveBeenCalled();
  });

  it('waits for both the paid entitlement and the text model before switching', () => {
    h.entitlements = [];
    start();
    const { rerender } = render(ui());
    act(() => void vi.advanceTimersByTime(1));
    expect(h.select).not.toHaveBeenCalled();

    h.entitlements = ['plan:paid'];
    rerender(ui({ accessibleModels: [] }));
    act(() => void vi.advanceTimersByTime(1));
    expect(h.select).not.toHaveBeenCalled();

    rerender(ui());
    act(() => void vi.advanceTimersByTime(1));
    expect(h.select).toHaveBeenCalledOnce();
  });

  it('waits for the plan, refreshing the models, then says when it gives up', () => {
    h.entitlements = [];
    start();
    render(ui({ accessibleModels: [] }));
    expect(text()).toContain('This chat moves to Opus when it is ready.');

    act(() => void vi.advanceTimersByTime(PLAN_POLL_MS));
    expect(h.invalidate).toHaveBeenCalledWith({ queryKey: ['entitlements'] });
    expect(h.invalidate).toHaveBeenCalledWith({ queryKey: ['llm', 'models'] });

    act(() => void vi.advanceTimersByTime(PLAN_POLL_LIMIT_MS));
    expect(text()).toContain('taking longer than usual');
    h.invalidate.mockClear();
    act(() => void vi.advanceTimersByTime(PLAN_POLL_MS * 5));
    expect(h.invalidate).not.toHaveBeenCalled();
  });

  it('asks the last question again as a new gated send, and closes only once it is accepted', async () => {
    start();
    useUpgradeReturnNote.getState().markModelApplied('cs_test_1');
    render(ui({ selectedModelId: 'opus' }));

    h.sendPrompt.mockResolvedValueOnce(false);
    await act(async () => void fireEvent.click(screen.getByTestId('upgrade-return-rerun-btn')));
    expect(h.sendPrompt).toHaveBeenCalledWith('Why is the sky blue?', { respectBlockedState: true });
    expect(screen.getByTestId('upgrade-return-note')).toBeTruthy();

    await act(async () => void fireEvent.click(screen.getByTestId('upgrade-return-rerun-btn')));
    expect(screen.queryByTestId('upgrade-return-note')).toBeNull();
  });

  it('claims the replay once while a send is pending and keeps a newer notice', async () => {
    let finish: (accepted: boolean) => void = () => {};
    h.sendPrompt.mockReturnValueOnce(
      new Promise<boolean>(resolve => {
        finish = resolve;
      })
    );
    start();
    useUpgradeReturnNote.getState().markModelApplied('cs_test_1');
    render(ui({ selectedModelId: 'opus' }));

    const button = screen.getByTestId('upgrade-return-rerun-btn');
    act(() => {
      fireEvent.click(button);
      fireEvent.click(button);
    });
    expect(h.sendPrompt).toHaveBeenCalledOnce();
    act(() => useUpgradeReturnNote.getState().start({ userId: 'u1', model: null, checkoutSessionId: 'cs_test_2' }, {}));
    await act(async () => finish(true));

    expect(useUpgradeReturnNote.getState().current?.checkoutSessionId).toBe('cs_test_2');
  });

  it('offers the rerun only while the message box is empty', () => {
    useChatInput.setState({ chatInputValue: 'And what about winter?' });
    start();
    useUpgradeReturnNote.getState().markModelApplied('cs_test_1');
    render(ui({ selectedModelId: 'opus' }));
    expect(text()).toContain('This chat now uses Opus.');
    expect(screen.queryByTestId('upgrade-return-rerun')).toBeNull();

    act(() => useChatInput.setState({ chatInputValue: '' }));
    expect(screen.getByTestId('upgrade-return-rerun')).toBeTruthy();
  });

  it('welcomes an upgrade that did not start from a model without switching anything', () => {
    useUpgradeReturnNote.getState().start({ userId: 'u1', model: null, checkoutSessionId: 'cs_test_1' }, {});
    render(ui());
    act(() => void vi.runOnlyPendingTimers());

    expect(text()).toContain('open in the model picker');
    expect(h.select).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('upgrade-return-dismiss'));
    expect(screen.queryByTestId('upgrade-return-note')).toBeNull();
  });
});

describe('rerunnablePrompt', () => {
  const later = new Date('2026-01-02T00:00:00Z');

  it('takes the latest turn whatever the list order', () => {
    const newer = turn({ prompt: 'Newer', timestamp: later });
    expect(rerunnablePrompt([newer, turn()], 'u1')).toBe('Newer');
    expect(rerunnablePrompt([turn(), newer], 'u1')).toBe('Newer');
  });

  it.each([
    ['no turns', []],
    ['an unanswered turn', [turn({ reply: null })]],
    ['an unknown sender', [turn({ promptMeta: undefined })]],
    ['a stopped turn', [turn({ status: 'stopped' })]],
    ['a failed turn', [turn({ type: 'error' })]],
    ['a turn with files', [turn({ fabFileIds: ['f1'] })]],
    ['a turn with images', [turn({ images: ['i1'] })]],
    ["someone else's turn", [turn({ promptMeta: { session: { userId: 'u2' } } as IChatHistoryItem['promptMeta'] })]],
  ] as [string, IChatHistoryItem[]][])('offers nothing for %s', (_label, history) => {
    expect(rerunnablePrompt(history, 'u1')).toBeNull();
  });
});
