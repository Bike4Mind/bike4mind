import { describe, it, expect, vi } from 'vitest';
import type { TFunction } from 'i18next';
import { sendPromptViaComposer } from './sendPromptViaComposer';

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

  describe('into a live voice call', () => {
    const base = {
      sendBlockedReason: null,
      shouldToastBlockedSend: () => true,
      toastInfo: vi.fn(),
      t,
      handleSendClick: vi.fn(),
    };

    it('sends into a live call even while a turn is generating', async () => {
      const handleSendClick = vi.fn();
      const toastInfo = vi.fn();
      const sent = await sendPromptViaComposer({
        ...base,
        prompt: 'APAC too',
        sendBlockedReason: 'generating',
        handleSendClick,
        toastInfo,
        sendIntoCall: () => true,
      });
      expect(sent).toBe(true);
      expect(handleSendClick).not.toHaveBeenCalled();
      expect(toastInfo).not.toHaveBeenCalled();
    });

    it('falls back to the normal gate when the call does not take it', async () => {
      const handleSendClick = vi.fn();
      const sent = await sendPromptViaComposer({
        ...base,
        prompt: 'hi',
        sendBlockedReason: 'generating',
        handleSendClick,
        sendIntoCall: () => false,
      });
      expect(sent).toBe(false);
      expect(handleSendClick).not.toHaveBeenCalled();
    });

    it('sends to the chat when the call does not take it and nothing blocks', async () => {
      const handleSendClick = vi.fn().mockResolvedValue(undefined);
      const sent = await sendPromptViaComposer({ ...base, handleSendClick, sendIntoCall: () => false });
      expect(sent).toBe(true);
      expect(handleSendClick).toHaveBeenCalledTimes(1);
    });
  });
});
