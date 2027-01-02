import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
} from '@tanstack/react-router';
import type { IFabFileDocument } from '@bike4mind/common';

/**
 * Files added while no chat is open (Files Manager on Gears or Projects writes them to the ''
 * bucket, see Files/Browser/Content.tsx) must still be on the composer after New Chat. Driven
 * through a real TanStack router with router.tsx's shape, the real notebook shell and /new page,
 * and the real workbench store; only the chat surface is a stub that shows the bucket /new reads.
 */

const h = vi.hoisted(() => ({ currentSessionId: null as string | null }));

vi.mock('@client/app/contexts/SessionsContext', async importOriginal => {
  const actual = await importOriginal<typeof import('@client/app/contexts/SessionsContext')>();
  return {
    ...actual,
    useSessions: () => ({
      currentSessionId: h.currentSessionId,
      setCurrentSession: vi.fn(),
      setCurrentSessionId: (id: string | null) => {
        h.currentSessionId = id;
      },
      setWorkBenchAgents: vi.fn(),
    }),
  };
});
// The real store lives in SessionsContext; these only cut its provider's import chain.
vi.mock('@client/app/utils/sessionsAPICalls', () => ({}));
vi.mock('@client/app/contexts/ApiContext', () => ({ api: {} }));
vi.mock('@client/app/contexts/UserContext', () => ({ useUser: Object.assign(vi.fn(), { getState: vi.fn() }) }));
vi.mock('@client/app/contexts/LLMContext', () => ({ useLLM: Object.assign(vi.fn(), { getState: vi.fn() }) }));
vi.mock('@client/app/hooks/data/fabFiles', () => ({}));
vi.mock('@client/app/hooks/data/agents', () => ({}));
vi.mock('@client/app/hooks/data/settings', () => ({}));
vi.mock('@client/app/utils/react-query', () => ({}));
vi.mock('@client/app/utils/dexie', () => ({ dexie: {} }));
vi.mock('@client/app/utils/userAPICalls', () => ({}));
vi.mock('@client/app/contexts/UserSettingsContext', () => ({}));
vi.mock('@client/app/hooks/useFeatureEnabled', () => ({}));
vi.mock('@client/app/components/Session/SessionContainer', async () => {
  const { useWorkBenchFiles } = await import('@client/app/contexts/SessionsContext');
  const SessionContainerStub = ({ currentSessionId }: { currentSessionId?: string }) => {
    const files = useWorkBenchFiles(currentSessionId ?? null);
    return <div data-testid="session-container-files">{`${files.length} file`}</div>;
  };
  return { default: SessionContainerStub };
});
vi.mock('@client/app/components/Session/NotebookFilepondProvider', () => ({
  NotebookFilepondProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('@client/app/components/datalake/DataLakeChatSurface', () => ({
  default: ({ chat }: { chat: React.ReactNode }) => <>{chat}</>,
}));
vi.mock('@client/app/hooks/data/sessions', () => ({
  useGetSession: () => ({ isPending: false }),
}));
vi.mock('./$id', () => ({ default: () => null }));
vi.mock('@client/app/hooks/useSessionLayout', () => ({
  clearSessionScopedViewerState: vi.fn(),
  setSessionLayout: vi.fn(),
}));
vi.mock('@client/app/hooks/useDocumentTitle', () => ({ useDocumentTitle: vi.fn() }));
vi.mock('@client/app/hooks/useQuestPreparation', () => ({
  useQuestPreparation: () => ({ setPreparingQuest: vi.fn(), isPreparingQuest: false }),
}));

import NotebookShell from './shell';
import { useWorkBenchStore } from '@client/app/contexts/SessionsContext';

const buildRouter = (initialPath: string) => {
  const rootRoute = createRootRoute({ component: () => <Outlet /> });
  const gearsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/gears',
    component: () => <div data-testid="gears-page" />,
  });
  const shellRoute = createRoute({ getParentRoute: () => rootRoute, id: 'notebook-shell', component: NotebookShell });
  const newRoute = createRoute({ getParentRoute: () => shellRoute, path: '/new' });
  const notebookRoute = createRoute({ getParentRoute: () => shellRoute, path: '/notebooks/$id' });
  return createRouter({
    routeTree: rootRoute.addChildren([gearsRoute, shellRoute.addChildren([newRoute, notebookRoute])]),
    history: createMemoryHistory({ initialEntries: [initialPath] }),
  });
};

type TestRouter = ReturnType<typeof buildRouter>;

const go = async (router: TestRouter, path: string) => {
  await act(async () => {
    await router.navigate({ to: path });
  });
};

const file = (id: string) => ({ id, fileName: `${id}.pdf`, mimeType: 'application/pdf' }) as IFabFileDocument;

// What the Files Manager add does with currentSessionId null (Content.tsx handleAdd).
const stageWithNoChat = (f: IFabFileDocument) =>
  act(() => {
    useWorkBenchStore.getState().setWorkBenchFiles(h.currentSessionId ?? '', prev => [...prev, f]);
  });

const filesShown = () => screen.getByTestId('session-container-files').textContent;

beforeEach(() => {
  h.currentSessionId = null;
  useWorkBenchStore.setState({ sessionStates: {} });
});

describe('New Chat after adding a file with no chat open', () => {
  it('keeps a file added on Gears when New Chat opens /new', async () => {
    const router = buildRouter('/gears');
    render(<RouterProvider router={router} />);
    expect(await screen.findByTestId('gears-page')).toBeTruthy();

    stageWithNoChat(file('report'));
    await go(router, '/new');

    expect(filesShown()).toBe('1 file');
    expect(
      useWorkBenchStore
        .getState()
        .getWorkBenchFiles('')
        .map(f => f.id)
    ).toEqual(['report']);
  });

  it('keeps a file added on the New Chat page when New Chat is pressed again', async () => {
    const router = buildRouter('/new');
    render(<RouterProvider router={router} />);
    expect(await screen.findByTestId('session-container-files')).toBeTruthy();

    stageWithNoChat(file('report'));
    expect(filesShown()).toBe('1 file');
    await go(router, '/new');

    expect(filesShown()).toBe('1 file');
  });

  it('keeps a file added on the New Chat page across a trip to Gears and back', async () => {
    const router = buildRouter('/new');
    render(<RouterProvider router={router} />);
    expect(await screen.findByTestId('session-container-files')).toBeTruthy();

    stageWithNoChat(file('report'));
    await go(router, '/gears');
    await go(router, '/new');

    expect(filesShown()).toBe('1 file');
  });

  it("still clears other sessions' files when entering /new with no chat open", async () => {
    const router = buildRouter('/gears');
    render(<RouterProvider router={router} />);
    expect(await screen.findByTestId('gears-page')).toBeTruthy();

    act(() => {
      useWorkBenchStore.getState().setWorkBenchFiles('nb-old', [file('old')]);
      useWorkBenchStore.getState().setWorkBenchHydrated('nb-old', true);
    });
    stageWithNoChat(file('report'));
    await go(router, '/new');

    expect(Object.keys(useWorkBenchStore.getState().sessionStates)).toEqual(['']);
  });
});

describe('New Chat from an open notebook', () => {
  it('clears every bucket, the new-notebook one included', async () => {
    h.currentSessionId = 'nb-1';
    const router = buildRouter('/notebooks/nb-1');
    render(<RouterProvider router={router} />);
    expect(await screen.findByTestId('session-container-files')).toBeTruthy();

    act(() => {
      useWorkBenchStore.getState().setWorkBenchFiles('nb-1', [file('pinned')]);
      // A first send leaves its files in '' (the notebook then gets its own id), so this must go too.
      useWorkBenchStore.getState().setWorkBenchFiles('', [file('sent-earlier')]);
    });
    await go(router, '/new');

    expect(filesShown()).toBe('0 file');
    expect(useWorkBenchStore.getState().sessionStates).toEqual({});
  });

  it('clears the files when New Chat is pressed on a notebook reached from Gears', async () => {
    // The chat context keeps the last notebook while another page is open.
    h.currentSessionId = 'nb-1';
    const router = buildRouter('/gears');
    render(<RouterProvider router={router} />);
    expect(await screen.findByTestId('gears-page')).toBeTruthy();

    act(() => {
      useWorkBenchStore.getState().setWorkBenchFiles('', [file('sent-earlier')]);
    });
    await go(router, '/new');

    expect(filesShown()).toBe('0 file');
  });
});

describe('New Chat after a first send from New Chat', () => {
  // The session ids useSendMessage sets on a first send (optimistic, then the real one). It never
  // empties the '' bucket: the staged files become the new notebook's through knowledgeIds.
  const firstSend = async (router: TestRouter) => {
    stageWithNoChat(file('report'));
    h.currentSessionId = 'optimistic-1';
    await go(router, '/notebooks/optimistic-1');
    h.currentSessionId = 'nb-x';
    await go(router, '/notebooks/nb-x');
    expect(
      useWorkBenchStore
        .getState()
        .getWorkBenchFiles('')
        .map(f => f.id)
    ).toEqual(['report']);
  };

  // Deleting the open chat (SidenavItem) and an expired temporary chat (useCloseTemporaryChat) both
  // navigate to /new without touching the current session, like the New Chat button.
  it('shows no file on /new reached from the new notebook', async () => {
    const router = buildRouter('/new');
    render(<RouterProvider router={router} />);
    expect(await screen.findByTestId('session-container-files')).toBeTruthy();
    await firstSend(router);

    await go(router, '/new');

    expect(filesShown()).toBe('0 file');
    expect(useWorkBenchStore.getState().sessionStates).toEqual({});
  });

  it('shows no file on /new reached from Gears', async () => {
    const router = buildRouter('/new');
    render(<RouterProvider router={router} />);
    expect(await screen.findByTestId('session-container-files')).toBeTruthy();
    await firstSend(router);

    await go(router, '/gears');
    await go(router, '/new');

    expect(filesShown()).toBe('0 file');
  });

  it('keeps the file for a retry when the first send fails to dispatch', async () => {
    // useSendMessage's dispatch-failure rollback clears the session, then navigates back to /new.
    const router = buildRouter('/new');
    render(<RouterProvider router={router} />);
    expect(await screen.findByTestId('session-container-files')).toBeTruthy();
    stageWithNoChat(file('report'));
    h.currentSessionId = 'optimistic-1';
    await go(router, '/notebooks/optimistic-1');

    h.currentSessionId = null;
    await go(router, '/new');

    expect(filesShown()).toBe('1 file');
  });
});
