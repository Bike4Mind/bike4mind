// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { chatBackedHostBridge } from '../__fixtures__/chatBackedHostBridge';
import { useLocalHistory } from './localHistory';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Hook = ReturnType<typeof useLocalHistory>;

let root: Root | null = null;
let container: HTMLElement | null = null;

function Probe({ onRender }: { onRender: (value: Hook) => void }) {
  onRender(useLocalHistory('', 'chat'));
  return null;
}

function renderHook() {
  const result: { current: Hook } = { current: undefined as unknown as Hook };
  container = document.createElement('div');
  root = createRoot(container);
  act(() => {
    root?.render(<Probe onRender={value => (result.current = value)} />);
  });
  return result;
}

const setMessageSearch =
  vi.fn<
    (change: {
      enabled?: boolean;
      nudgeDismissed?: true;
    }) => Promise<{ enabled: boolean; explicit: boolean; nudgeDismissed: boolean }>
  >();
const messageSearchState = vi.fn(async () => ({ enabled: false, explicit: false, nudgeDismissed: false }));

beforeEach(() => {
  setMessageSearch.mockReset();
  messageSearchState.mockReset().mockResolvedValue({ enabled: false, explicit: false, nudgeDismissed: false });
  Object.assign(window, {
    b4m: {
      host: chatBackedHostBridge(),
      chat: { setMessageSearch, messageSearchState },
    },
  });
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

it('catches a setMessageSearch failure, reports it, and clears it on a later success', async () => {
  setMessageSearch.mockRejectedValueOnce(new Error('Host unreachable'));
  const result = renderHook();
  await act(async () => undefined);

  expect(result.current.messageSearchError).toBeNull();
  await act(async () => {
    await result.current.setMessageSearch({ enabled: true });
  });
  expect(result.current.messageSearchError).toBe('Could not change message search. Host unreachable');

  setMessageSearch.mockResolvedValueOnce({ enabled: true, explicit: true, nudgeDismissed: false });
  await act(async () => {
    await result.current.setMessageSearch({ enabled: true });
  });
  expect(result.current.messageSearchError).toBeNull();
  expect(result.current.messageSearch).toEqual({ enabled: true, explicit: true, nudgeDismissed: false });
});
