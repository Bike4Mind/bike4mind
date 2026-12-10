import { describe, expect, it } from 'vitest';
import { OPTIMISTIC_ID_PREFIX, type ChatSession } from './chat';
import {
  isLinkedChatBusy,
  isLinkedReplyRunning,
  isLinkedWebSend,
  isLinkedWebSession,
  isUnsentWebChat,
  LINKED_RUNNING_LEASE_MS,
  linkedSendBlocker,
  draftCanStartOnWeb,
  localCopyExplanation,
  newWebChatRequestSchema,
} from './webLinkedChat';

const webChat = (overrides: Partial<ChatSession> = {}): ChatSession => ({
  id: 'bw-scope-nb1',
  title: 'Notebook',
  model: 'claude-sonnet',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  mode: 'chat',
  approvalMode: 'ask',
  reasoningEffort: 'default',
  importOrigin: { kind: 'b4m-web', sourceId: 'nb1', importedAt: '', sourceUpdatedAt: '' },
  messages: [{ id: 'bw-q1-p', role: 'user', content: 'hi', createdAt: '2026-01-01T00:00:00.000Z' }],
  ...overrides,
});

const plain = { attachments: 0 };

describe('isLinkedWebSend', () => {
  it('sends a plain message in a synced web chat to the web session', () => {
    expect(isLinkedWebSend(webChat(), plain)).toBe(true);
  });

  it('stays synced after sharing a folder with Desktop', () => {
    expect(isLinkedWebSend(webChat({ grantedDirectories: ['/tmp/x'] }), plain)).toBe(true);
  });

  it.each([
    [
      'Claude Code imports',
      { importOrigin: { kind: 'claude-code' as const, sourceId: 's', importedAt: '', sourceUpdatedAt: '' } },
    ],
    [
      'Claude chat imports',
      { importOrigin: { kind: 'claude-chat' as const, sourceId: 's', importedAt: '', sourceUpdatedAt: '' } },
    ],
    ['code-mode sessions', { mode: 'code' as const }],
    [
      'web chats already continued here',
      {
        importOrigin: { kind: 'b4m-web' as const, sourceId: 'nb1', importedAt: '', sourceUpdatedAt: '', forkedAt: 'x' },
      },
    ],
    [
      'web chats holding a locally written message',
      { messages: [{ id: 'local-1', role: 'user' as const, content: 'hi', createdAt: '' }] },
    ],
    ['orchestrated chats', { orchestrate: true }],
    ['sessions that were never imported', { importOrigin: undefined }],
    ['chats on a model served from this machine', { model: 'local:ollama:llama3' }],
    ['chats with no model picked', { model: '' }],
  ])('keeps the local path for %s', (_name, overrides) => {
    expect(isLinkedWebSend(webChat(overrides), plain)).toBe(false);
  });

  it.each([
    ['editing a sent prompt', { attachments: 0, replaces: true }],
    ['a skill', { attachments: 0, skill: true }],
    ['notes riding with the message', { attachments: 0, notes: 1 }],
    ['a queue release, relay or loop', { attachments: 0, automated: true }],
  ])('keeps the local path for %s', (_name, request) => {
    expect(isLinkedWebSend(webChat(), request)).toBe(false);
  });
});

describe('linkedSendBlocker', () => {
  it.each([
    [{ attachments: 0, replaces: true }, 'edit'],
    [{ attachments: 0, skill: true }, 'skill'],
    [{ attachments: 0, notes: 2 }, 'notes'],
    [{ attachments: 1, automated: true }, 'automated'],
  ] as const)('names why %o needs a local copy', (request, reason) => {
    expect(linkedSendBlocker(webChat(), request)).toBe(reason);
  });

  it('lets a message with attachments through: they upload to the web files', () => {
    expect(linkedSendBlocker(webChat(), { attachments: 2 })).toBeNull();
  });

  it('puts the upload cause between the reason and what a copy does', () => {
    expect(localCopyExplanation('attachment', 'Your Bike4Mind storage is full.')).toMatch(
      /^These files couldn't be uploaded to the web chat\. Your Bike4Mind storage is full\. A local copy/
    );
  });

  it('names a model on this machine, and lets a plain message through', () => {
    expect(linkedSendBlocker(webChat({ model: 'local:ollama:llama3' }), plain)).toBe('local-model');
    expect(linkedSendBlocker(webChat(), plain)).toBeNull();
  });

  it('says the synced chat is left as it is', () => {
    expect(localCopyExplanation('folder')).toMatch(/^Shared folders only work on this computer.*keeps syncing\.$/);
  });
});

describe('isLinkedChatBusy', () => {
  it('is busy while this window replies or the web is still writing a reply', () => {
    expect(isLinkedChatBusy(webChat(), true)).toBe(true);
    const running = webChat({
      importOrigin: {
        kind: 'b4m-web',
        sourceId: 'nb1',
        importedAt: '',
        sourceUpdatedAt: '',
        runningSince: new Date().toISOString(),
      },
    });
    expect(isLinkedChatBusy(running, false)).toBe(true);
    expect(isLinkedChatBusy(webChat(), false)).toBe(false);
  });

  it('lets a running mark lapse once nothing has renewed it for the lease', () => {
    const since = Date.parse('2026-01-01T00:00:00.000Z');
    const origin = { runningSince: new Date(since).toISOString() };
    expect(isLinkedReplyRunning(origin, since + LINKED_RUNNING_LEASE_MS - 1)).toBe(true);
    expect(isLinkedReplyRunning(origin, since + LINKED_RUNNING_LEASE_MS)).toBe(false);
    expect(isLinkedReplyRunning({ runningSince: 'not a date' })).toBe(false);
    expect(isLinkedReplyRunning(undefined)).toBe(false);
  });

  it('stays busy while the window still draws the prompt it just sent', () => {
    const sent = webChat();
    sent.messages = [
      ...sent.messages,
      { id: `${OPTIMISTIC_ID_PREFIX}1`, role: 'user', content: 'next', createdAt: '2026-01-01T00:00:01.000Z' },
    ];
    expect(isLinkedChatBusy(sent, true)).toBe(true);
  });

  it('never blocks a chat that is not linked', () => {
    expect(isLinkedChatBusy(webChat({ mode: 'code' }), true)).toBe(false);
    expect(isLinkedWebSession(webChat({ mode: 'code' }))).toBe(false);
  });
});

describe('isUnsentWebChat', () => {
  it('is a synced web chat with no message yet', () => {
    expect(isUnsentWebChat(webChat({ messages: [] }))).toBe(true);
    expect(isUnsentWebChat(webChat({ messages: [], grantedDirectories: ['/repo'] }))).toBe(true);
  });

  it('is not one once a message is stored', () => {
    expect(isUnsentWebChat(webChat())).toBe(false);
  });

  it('is not one that is no longer synced, even when empty', () => {
    expect(isUnsentWebChat(webChat({ messages: [], orchestrate: true }))).toBe(false);
    expect(isUnsentWebChat(webChat({ messages: [], mode: 'code' }))).toBe(false);
  });

  it('is not an empty local chat', () => {
    expect(isUnsentWebChat(webChat({ messages: [], importOrigin: undefined }))).toBe(false);
  });
});

describe('draftCanStartOnWeb', () => {
  const draft = (overrides: Partial<Parameters<typeof draftCanStartOnWeb>[0]> = {}) => ({
    mode: 'chat' as const,
    model: 'claude-sonnet',
    ...overrides,
  });

  it('accepts a basic chat on a hosted model', () => {
    expect(draftCanStartOnWeb(draft())).toBe(true);
    expect(draftCanStartOnWeb(draft({ grantedDirectories: [] }))).toBe(true);
    expect(draftCanStartOnWeb(draft({ generation: {} }))).toBe(true);
  });

  it.each([
    ['code mode', { mode: 'code' as const }],
    ['studio mode', { mode: 'studio' as const }],
    ['orchestration', { orchestrate: true }],
    ['a project', { project: { id: 'p1', contextDirectories: [] } as unknown as ChatSession['project'] }],
    ['a granted folder', { grantedDirectories: ['/repo'] }],
    ['a local model', { model: 'local:llama' }],
    ['no model', { model: '' }],
    ['sampling overrides', { generation: { temperature: 0.2 } }],
  ])('refuses %s', (_, overrides) => {
    expect(draftCanStartOnWeb(draft(overrides))).toBe(false);
  });
});

describe('newWebChatRequestSchema', () => {
  it('accepts a model, a prompt (empty allowed) and an attachment count', () => {
    expect(newWebChatRequestSchema.safeParse({ model: 'm', prompt: 'hi', attachments: 0 }).success).toBe(true);
    expect(newWebChatRequestSchema.safeParse({ model: 'm', prompt: '', attachments: 2 }).success).toBe(true);
  });

  it.each([
    ['an empty model', { model: '', prompt: 'hi', attachments: 0 }],
    ['a missing prompt', { model: 'm', attachments: 0 }],
    ['a negative count', { model: 'm', prompt: 'hi', attachments: -1 }],
    ['a fractional count', { model: 'm', prompt: 'hi', attachments: 1.5 }],
    ['a non-object', 'hi'],
  ])('rejects %s', (_, value) => {
    expect(newWebChatRequestSchema.safeParse(value).success).toBe(false);
  });
});
