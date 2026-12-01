// @vitest-environment jsdom
import { chatBackedHostBridge } from '../__fixtures__/chatBackedHostBridge';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { ChatModelCatalog } from '@shared/chat';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FOCUS_RELOAD_MIN_MS, type ModelCatalogController } from './useChat';
import { useWebChatModelCatalog } from './useWebChatModelCatalog';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const listWebChatModels = vi.fn<(force: boolean) => Promise<ChatModelCatalog>>();
const listModels = vi.fn<() => Promise<ChatModelCatalog>>();
let authListeners: Array<(state: unknown) => void> = [];
let selectionListeners: Array<(selection: unknown) => void> = [];
let root: Root;
let host: HTMLElement;
let catalog: ModelCatalogController;

function Harness({ active }: { active: boolean }) {
  catalog = useWebChatModelCatalog(active);
  return null;
}

async function render(active: boolean) {
  await act(async () => root.render(<Harness active={active} />));
}

async function focusWindow() {
  await act(async () => {
    window.dispatchEvent(new Event('focus'));
  });
}

async function emitAuth(url: string) {
  await act(async () => {
    for (const listener of authListeners) listener({ status: 'signed-in', environment: { url } });
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  listWebChatModels.mockReset();
  listModels.mockReset();
  authListeners = [];
  selectionListeners = [];
  listWebChatModels.mockResolvedValue({ models: [{ id: 'gpt-5', name: 'GPT-5' }] });
  Object.assign(window, {
    b4m: {
      host: chatBackedHostBridge(),
      chat: { listWebChatModels, listModels },
      auth: {
        onStateChanged: (listener: (state: unknown) => void) => {
          authListeners.push(listener);
          listener({ status: 'signed-in', environment: { url: 'https://app.test' } });
          return () => (authListeners = authListeners.filter(item => item !== listener));
        },
      },
      account: {
        onSelectionChanged: (listener: (selection: unknown) => void) => {
          selectionListeners.push(listener);
          return () => (selectionListeners = selectionListeners.filter(item => item !== listener));
        },
      },
    },
  });
  host = document.createElement('div');
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
});

describe('useWebChatModelCatalog', () => {
  it('reads nothing while no synced chat is open', async () => {
    await render(false);
    await focusWindow();
    expect(listWebChatModels).not.toHaveBeenCalled();
    expect(listModels).not.toHaveBeenCalled();
  });

  it('reads the server list once when a synced chat opens', async () => {
    await render(true);
    expect(listWebChatModels).toHaveBeenCalledTimes(1);
    expect(listWebChatModels).toHaveBeenCalledWith(false);
    expect(catalog.models.map(model => model.id)).toEqual(['gpt-5']);
    expect(catalog.loading).toBe(false);
    expect(catalog.error).toBeNull();
  });

  it('reads again on focus, at most once per interval, and never on a timer', async () => {
    await render(true);
    await focusWindow();
    expect(listWebChatModels).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(FOCUS_RELOAD_MIN_MS * 4);
    });
    expect(listWebChatModels).toHaveBeenCalledTimes(1);

    await focusWindow();
    expect(listWebChatModels).toHaveBeenCalledTimes(2);
    expect(listWebChatModels).toHaveBeenLastCalledWith(false);
  });

  it('forces a read when the account or environment changes', async () => {
    await render(true);
    await emitAuth('https://other.test');
    expect(listWebChatModels).toHaveBeenCalledTimes(2);
    expect(listWebChatModels).toHaveBeenLastCalledWith(true);
  });

  it('reads again when the billing payer changes', async () => {
    await render(true);
    await act(async () => {
      for (const listener of selectionListeners) listener({ selectedOrganizationId: 'org-b' });
    });
    expect(listWebChatModels).toHaveBeenCalledTimes(2);
    expect(listWebChatModels).toHaveBeenLastCalledWith(false);
  });

  it('stops listening for payer changes when the synced chat closes', async () => {
    await render(true);
    await render(false);
    expect(selectionListeners).toHaveLength(0);
  });

  it("shows the list's own error", async () => {
    listWebChatModels.mockResolvedValue({ models: [], error: 'Could not load the model list from this server.' });
    await render(true);
    expect(catalog.error).toBe('Could not load the model list from this server.');
  });

  it('drops a read that lands after the chat closed', async () => {
    let resolve!: (catalog: ChatModelCatalog) => void;
    listWebChatModels.mockReturnValue(new Promise(done => (resolve = done)));
    await render(true);
    await render(false);
    await act(async () => resolve({ models: [{ id: 'late', name: 'late' }] }));
    expect(catalog.models).toEqual([]);
  });
});
