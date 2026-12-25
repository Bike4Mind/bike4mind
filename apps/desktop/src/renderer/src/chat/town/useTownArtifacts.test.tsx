// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ChatArtifactLibrary, ChatArtifactSummary } from '@shared/chat';
import { TOWN_ARTIFACTS_REFRESH_MS, useTownArtifacts } from './useTownArtifacts';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const library = (...ids: string[]): ChatArtifactLibrary => ({
  artifacts: ids.map(id => ({ id }) as ChatArtifactSummary),
  total: ids.length,
  hasMore: false,
});
const listArtifacts = vi.fn(async (): Promise<ChatArtifactLibrary> => library('a'));
const api = { listArtifacts };

let root: Root;
let seen: string[];
let hidden: boolean;

function Probe({ account, onScreen }: { account: string | null; onScreen: boolean }) {
  seen = useTownArtifacts(account, onScreen, api).map(artifact => artifact.id);
  return null;
}
const show = (account: string | null, onScreen = true) =>
  act(async () => root.render(<Probe account={account} onScreen={onScreen} />));

beforeEach(() => {
  vi.useFakeTimers();
  listArtifacts.mockReset().mockImplementation(async () => library('a'));
  hidden = false;
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => (hidden ? 'hidden' : 'visible'));
  root = createRoot(document.createElement('div'));
});
afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('reads the newest forty on screen, again every minute, and never while nobody can see it', async () => {
  await show('one', false);
  expect(listArtifacts).not.toHaveBeenCalled();
  await show('one');
  expect(seen).toEqual(['a']);
  expect(listArtifacts).toHaveBeenCalledExactlyOnceWith({
    offset: 0,
    limit: 40,
    sortBy: 'updatedAt',
    sortOrder: 'desc',
  });
  await act(async () => vi.advanceTimersByTime(TOWN_ARTIFACTS_REFRESH_MS));
  expect(listArtifacts).toHaveBeenCalledTimes(2);
  hidden = true;
  await act(async () => vi.advanceTimersByTime(TOWN_ARTIFACTS_REFRESH_MS));
  hidden = false;
  await show('one', false);
  await act(async () => vi.advanceTimersByTime(TOWN_ARTIFACTS_REFRESH_MS));
  expect(listArtifacts).toHaveBeenCalledTimes(2);
});

it('keeps the last list over a failed read', async () => {
  await show('one');
  listArtifacts.mockResolvedValueOnce({ ...library(), error: 'offline' }).mockRejectedValueOnce(new Error('gone'));
  await act(async () => vi.advanceTimersByTime(TOWN_ARTIFACTS_REFRESH_MS));
  await act(async () => vi.advanceTimersByTime(TOWN_ARTIFACTS_REFRESH_MS));
  expect(listArtifacts).toHaveBeenCalledTimes(3);
  expect(seen).toEqual(['a']);
});

it('drops the list with the account, and ignores an answer meant for the one before', async () => {
  await show('one');
  let answerLate: (value: ChatArtifactLibrary) => void = () => undefined;
  listArtifacts.mockReturnValueOnce(new Promise(resolve => (answerLate = resolve)));
  await act(async () => vi.advanceTimersByTime(TOWN_ARTIFACTS_REFRESH_MS));
  listArtifacts.mockImplementation(async () => library('b'));
  await show('two');
  await act(async () => answerLate(library('late')));
  expect(seen).toEqual(['b']);
  listArtifacts.mockImplementation(() => new Promise(() => {}));
  await show(null);
  await show('two');
  expect(seen).toEqual([]);
});
