import { describe, it, expect, vi } from 'vitest';
import type { TFunction } from 'i18next';
import { sendPromptViaComposer } from './sendPromptViaComposer';
import { getSendBlockedReason } from './sendBlockedReason';
import { composerDraftSessionId } from './useMessageDraft';

const t = ((_key: string, fallback: string) => fallback) as unknown as TFunction;

describe('sendPromptViaComposer', () => {
  it('does not call handleSendClick and resolves false when a reason blocks the send', async () => {
    const handleSendClick = vi.fn();
    const toastInfo = vi.fn();
    const shouldToastBlockedSend = vi.fn().mockReturnValue(true);
    const onBlocked = vi.fn();

    const sent = await sendPromptViaComposer({
      prompt: '2) Extend',
      sendBlockedReason: 'uploading',
      shouldToastBlockedSend,
      toastInfo,
      t,
      handleSendClick,
      onBlocked,
    });

    expect(sent).toBe(false);
    expect(handleSendClick).not.toHaveBeenCalled();
    expect(toastInfo).toHaveBeenCalledWith('Uploading files...');
    expect(onBlocked).toHaveBeenCalledWith('uploading');
  });

  it('still reports the block when the toast gate stays silent, so analytics sees every reason', async () => {
    const handleSendClick = vi.fn();
    const toastInfo = vi.fn();
    const shouldToastBlockedSend = vi.fn().mockReturnValue(false);
    const onBlocked = vi.fn();

    await sendPromptViaComposer({
      sendBlockedReason: 'reconnecting',
      shouldToastBlockedSend,
      toastInfo,
      t,
      handleSendClick,
      onBlocked,
    });

    expect(toastInfo).not.toHaveBeenCalled();
    expect(onBlocked).toHaveBeenCalledWith('reconnecting');
    expect(handleSendClick).not.toHaveBeenCalled();
  });

  it('sends the prompt through handleSendClick when nothing blocks it', async () => {
    const handleSendClick = vi.fn().mockResolvedValue(undefined);
    const sent = await sendPromptViaComposer({
      prompt: '2) Extend',
      sendBlockedReason: null,
      shouldToastBlockedSend: vi.fn(),
      toastInfo: vi.fn(),
      t,
      handleSendClick,
    });

    expect(sent).toBe(true);
    expect(handleSendClick).toHaveBeenCalledWith('2) Extend', { onRefused: expect.any(Function) });
  });

  it('ignores shouldToastBlockedSend entirely when sendBlockedReason is null - the ungated, chess-style caller', async () => {
    const handleSendClick = vi.fn().mockResolvedValue(undefined);
    const shouldToastBlockedSend = vi.fn().mockReturnValue(true);
    const toastInfo = vi.fn();

    const sent = await sendPromptViaComposer({
      prompt: 'I play e4 [FEN: ...]',
      sendBlockedReason: null,
      shouldToastBlockedSend,
      toastInfo,
      t,
      handleSendClick,
    });

    expect(sent).toBe(true);
    expect(shouldToastBlockedSend).not.toHaveBeenCalled();
    expect(toastInfo).not.toHaveBeenCalled();
    expect(handleSendClick).toHaveBeenCalledWith('I play e4 [FEN: ...]', { onRefused: expect.any(Function) });
  });

  it('resolves false when handleSendClick reports the send as refused', async () => {
    const handleSendClick = vi.fn(async (_prompt?: string, options?: { onRefused?: () => void }) => {
      options?.onRefused?.();
      return undefined;
    });

    const sent = await sendPromptViaComposer({
      prompt: '2) Extend',
      sendBlockedReason: null,
      shouldToastBlockedSend: vi.fn(),
      toastInfo: vi.fn(),
      t,
      handleSendClick,
    });

    expect(sent).toBe(false);
  });
});

describe('sendPromptViaComposer - live voice call', () => {
  const base = () => ({
    prompt: 'hello',
    shouldToastBlockedSend: vi.fn().mockReturnValue(true),
    toastInfo: vi.fn(),
    t,
    handleSendClick: vi.fn().mockResolvedValue(undefined),
    onBlocked: vi.fn(),
  });

  it('resolves true without the gate or handleSendClick when the call takes the send', async () => {
    const params = base();
    const sendIntoCall = vi.fn().mockReturnValue(true);

    const sent = await sendPromptViaComposer({ ...params, sendBlockedReason: 'uploading', sendIntoCall });

    expect(sent).toBe(true);
    expect(sendIntoCall).toHaveBeenCalledTimes(1);
    expect(params.handleSendClick).not.toHaveBeenCalled();
    expect(params.onBlocked).not.toHaveBeenCalled();
    expect(params.toastInfo).not.toHaveBeenCalled();
  });

  it('falls through to the gate when the call does not take the send', async () => {
    const params = base();
    const sendIntoCall = vi.fn().mockReturnValue(false);

    const sent = await sendPromptViaComposer({ ...params, sendBlockedReason: 'uploading', sendIntoCall });

    expect(sent).toBe(false);
    expect(params.onBlocked).toHaveBeenCalledWith('uploading');
    expect(params.handleSendClick).not.toHaveBeenCalled();
  });

  it('falls through to handleSendClick when the call does not take an ungated send', async () => {
    const params = base();
    const sendIntoCall = vi.fn().mockReturnValue(false);

    const sent = await sendPromptViaComposer({ ...params, sendBlockedReason: null, sendIntoCall });

    expect(sent).toBe(true);
    expect(params.handleSendClick).toHaveBeenCalledWith('hello', { onRefused: expect.any(Function) });
  });
});

// SessionBottom's wiring for a notebook opened by URL or reload: the host names nb-1 while the
// sessions context is still null, then the context adopts it (see SessionBottom.blockedSendGate.test.ts).
describe('sendPromptViaComposer - Enter while the notebook opens', () => {
  const ready = {
    isGenerating: false,
    submitting: false,
    isModelsLoading: false,
    isModelsError: false,
    hasModels: true,
    isSocketOpen: true,
    hasSocketEverOpened: true,
    hasActiveUploads: false,
  };
  const reasonFor = (contextId: string | null, openingId: string) =>
    getSendBlockedReason({ ...ready, isSessionOpening: composerDraftSessionId(contextId, openingId) !== contextId });

  it('holds the Enter with a hint before the notebook is open, then sends once it is', async () => {
    const handleSendClick = vi.fn().mockResolvedValue(undefined);
    const toastInfo = vi.fn();
    const send = (contextId: string | null) =>
      sendPromptViaComposer({
        sendBlockedReason: reasonFor(contextId, 'nb-1'),
        shouldToastBlockedSend: () => true,
        toastInfo,
        t,
        handleSendClick,
      });

    expect(await send(null)).toBe(false);
    expect(handleSendClick).not.toHaveBeenCalled();
    expect(toastInfo).toHaveBeenCalledWith('Loading notebook...');

    expect(await send('nb-1')).toBe(true);
    expect(handleSendClick).toHaveBeenCalledTimes(1);
  });
});
