import { useState, type ReactNode } from 'react';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultStudioTimeline, type StudioCompositionResponse } from '@bike4mind/common';
import { studioCompositionKeys, useUpdateStudioComposition } from '@client/app/hooks/data/studioCompositions';
import { getThemeConfig } from '@client/app/utils/themes';

const h = vi.hoisted(() => ({ get: vi.fn(), patch: vi.fn() }));

vi.mock('@client/app/contexts/ApiContext', () => ({ api: { get: h.get, patch: h.patch } }));
vi.mock('sonner', () => ({ toast: { error: vi.fn() } }));
vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, ...props }: { children: ReactNode }) => (
    <a {...props} href="#">
      {children}
    </a>
  ),
  useNavigate: () => vi.fn(),
}));
vi.mock('@client/app/hooks/useDocumentTitle', () => ({ useDocumentTitle: () => {} }));
vi.mock('@client/app/hooks/data/sessions', () => ({ useGetSession: () => ({ data: undefined }) }));
vi.mock('../v2/StudioV2Frame', () => ({ default: ({ children }: { children: ReactNode }) => <div>{children}</div> }));
vi.mock('./DirectChatPanel', () => ({ default: () => null }));
vi.mock('./ExportPanel', () => ({ ReadyToExportBanner: () => null }));
vi.mock('./useDirectedProductionRun', () => ({ useDirectedProductionRun: () => ({ isLocked: false }) }));
vi.mock('./useProductionActions', () => ({ useProductionActions: () => ({ running: null }) }));
vi.mock('./useDirectRunProgress', () => ({
  useDirectRunProgress: () => ({
    isActive: false,
    executionId: null,
    progress: { steps: { assemble: { state: 'pending' } } },
  }),
}));
// Like the real editor, the stub seeds its draft once, on mount.
vi.mock('./ProductionEditor', () => ({
  default: function Editor({ composition }: { composition: StudioCompositionResponse }) {
    const [draft, setDraft] = useState(composition.title);
    return <input data-testid="editor-draft" value={draft} onChange={event => setDraft(event.target.value)} />;
  },
}));

import ProductionEditorPage from './ProductionEditorPage';

const ID = 'c'.repeat(24);
const OTHER_ID = 'd'.repeat(24);

const production = (title: string, id = ID) => ({
  id,
  title,
  template: 'ad_campaign' as const,
  brief: {},
  brandKit: { colors: [], productFileIds: [] },
  shots: [],
  timeline: defaultStudioTimeline('ad_campaign'),
  createdAt: new Date('2026-11-01T10:00:00Z'),
  updatedAt: new Date('2026-11-02T10:00:00Z'),
});
const response = (title: string, id = ID) => ({ data: { composition: production(title, id) } });

const deferred = () => {
  let resolve!: (value: unknown) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};
const settle = (run: () => void = () => {}) =>
  act(async () => {
    run();
    await new Promise(resolve => setTimeout(resolve));
  });

const appTheme = extendTheme({ ...getThemeConfig() });
let client: QueryClient;
const Providers = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={client}>
    <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
  </QueryClientProvider>
);
const renderPage = () => render(<ProductionEditorPage compositionId={ID} />, { wrapper: Providers });
const cache = (title: string, id = ID) => client.setQueryData(studioCompositionKeys.detail(id), production(title, id));
const draft = () => screen.queryByTestId('editor-draft');

beforeEach(() => {
  h.get.mockReset();
  h.patch.mockReset();
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

describe('ProductionEditorPage', () => {
  it('builds the editor from the copy fetched for this visit, not the cached one', async () => {
    cache('Cached');
    const get = deferred();
    h.get.mockReturnValue(get.promise);
    renderPage();
    await settle();
    expect(draft()).not.toBeInTheDocument();
    expect(screen.getByTestId('production-editor-loading')).toBeInTheDocument();

    await settle(() => get.resolve(response('Fresh')));
    await waitFor(() => expect(draft()).toHaveValue('Fresh'));
  });

  it('shows the error, with no spinner or stale editor, when that fetch fails', async () => {
    cache('Cached');
    h.get.mockRejectedValue(new Error('offline'));
    renderPage();
    await settle();
    expect(await screen.findByTestId('production-editor-error')).toBeInTheDocument();
    expect(screen.getByTestId('production-back-link')).toBeInTheDocument();
    expect(screen.queryByTestId('production-editor-loading')).not.toBeInTheDocument();
    expect(draft()).not.toBeInTheDocument();
  });

  it('keeps edits through later refetches, whether they succeed or fail', async () => {
    h.get.mockResolvedValue(response('Fresh'));
    renderPage();
    await settle();
    fireEvent.change(await screen.findByTestId('editor-draft'), { target: { value: 'My edit' } });

    h.get.mockResolvedValue(response('Changed elsewhere'));
    await act(() => client.invalidateQueries({ queryKey: studioCompositionKeys.detail(ID) }));
    await waitFor(() => expect(draft()).toHaveValue('My edit'));

    h.get.mockRejectedValue(new Error('offline'));
    await act(() => client.invalidateQueries({ queryKey: studioCompositionKeys.detail(ID) }));
    await settle();
    await waitFor(() => expect(draft()).toHaveValue('My edit'));
    expect(screen.queryByTestId('production-editor-error')).not.toBeInTheDocument();
  });

  it('waits again when the same page moves to another cached production', async () => {
    h.get.mockResolvedValue(response('First'));
    const view = renderPage();
    await settle();

    cache('Cached other', OTHER_ID);
    const get = deferred();
    h.get.mockReturnValue(get.promise);
    view.rerender(<ProductionEditorPage compositionId={OTHER_ID} />);
    await settle();
    expect(draft()).not.toBeInTheDocument();

    await settle(() => get.resolve(response('Fresh other', OTHER_ID)));
    await waitFor(() => expect(draft()).toHaveValue('Fresh other'));
  });

  it('does not let an older fetch overwrite a save from the previous visit', async () => {
    cache('Cached');
    const patch = deferred();
    const get = deferred();
    h.patch.mockReturnValue(patch.promise);
    h.get.mockReturnValue(get.promise);
    const save = renderHook(() => useUpdateStudioComposition(ID), { wrapper: Providers });
    await settle(() => save.result.current.mutate({ title: 'Saved' }));
    renderPage();
    await settle(() => patch.resolve(response('Saved')));
    await settle(() => get.resolve(response('Before the save')));
    await waitFor(() => expect(draft()).toHaveValue('Saved'));
  });
});
