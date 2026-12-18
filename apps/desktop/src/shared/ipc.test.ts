import { describe, expect, it } from 'vitest';
import { IPC_CHANNELS } from './ipc';

describe('IPC_CHANNELS', () => {
  it('maps every name to a distinct channel', () => {
    const channels = Object.values(IPC_CHANNELS);
    expect(new Set(channels).size).toBe(channels.length);
  });

  // These four now travel the host protocol (`sessionActions`); a revived channel would be a
  // second path around the capability gate.
  it('has no channel for the session actions the host protocol serves', () => {
    const names = ['chatClearContext', 'chatCompactContext', 'chatSetSessionPinned', 'chatTaskAction'];
    const channels = ['chat:clear-context', 'chat:compact-context', 'chat:set-session-pinned', 'chat:task-action'];
    for (const name of names) expect(IPC_CHANNELS).not.toHaveProperty(name);
    for (const channel of channels) expect(Object.values(IPC_CHANNELS)).not.toContain(channel);
  });

  // History travels the host protocol (`history`) too.
  it('has no channel for the local history the host protocol serves', () => {
    const names = [
      'chatSetSessionHistory',
      'chatSearchHistory',
      'chatClearHistory',
      'chatHistoryState',
      'chatHistoryChanged',
    ];
    const channels = [
      'chat:set-session-history',
      'chat:search-history',
      'chat:clear-history',
      'chat:history-state',
      'chat:history-changed',
    ];
    for (const name of names) expect(IPC_CHANNELS).not.toHaveProperty(name);
    for (const channel of channels) expect(Object.values(IPC_CHANNELS)).not.toContain(channel);
  });

  // Background processes travel the host protocol (`backgroundControl`) too.
  it('has no channel for the background processes the host protocol serves', () => {
    const names = ['chatListBackground', 'chatReadBackground', 'chatStopBackground', 'chatMoveToBackground'];
    const channels = [
      'chat:list-background',
      'chat:read-background',
      'chat:stop-background',
      'chat:move-to-background',
    ];
    for (const name of names) expect(IPC_CHANNELS).not.toHaveProperty(name);
    for (const channel of channels) expect(Object.values(IPC_CHANNELS)).not.toContain(channel);
  });

  // Loops travel the host protocol (`loops`) too.
  it('has no channel for the loops the host protocol serves', () => {
    const names = ['chatLoopCommand', 'chatGetLoop', 'chatLoopChanged'];
    const channels = ['chat:loop-command', 'chat:get-loop', 'chat:loop-changed'];
    for (const name of names) expect(IPC_CHANNELS).not.toHaveProperty(name);
    for (const channel of channels) expect(Object.values(IPC_CHANNELS)).not.toContain(channel);
  });

  it('namespaces every channel', () => {
    for (const channel of Object.values(IPC_CHANNELS)) {
      expect(channel).toMatch(/^[a-z]+:[a-z-]+$/);
    }
  });

  // The renderer may only learn derived auth state. A channel named for a credential is the
  // shape this boundary fails in, so name the rule here rather than trusting review.
  it('exposes no channel that reads a credential', () => {
    for (const channel of Object.values(IPC_CHANNELS)) {
      expect(channel).not.toMatch(/token|secret|credential|device-code/);
    }
  });

  // An approval is answered in the conversation that raised it and nowhere else. A channel
  // carrying the whole pending set to any open window is what let one conversation's prompt
  // interrupt another, so name the rule here rather than trusting review.
  it('exposes no channel that feeds one conversation approvals from another', () => {
    for (const channel of Object.values(IPC_CHANNELS)) {
      expect(channel).not.toMatch(/pending-approval/);
    }
  });
});
