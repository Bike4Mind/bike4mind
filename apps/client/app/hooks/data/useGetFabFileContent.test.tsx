import React from 'react';
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IFabFileDocument } from '@bike4mind/common';

const h = vi.hoisted(() => ({ get: vi.fn(), byId: vi.fn(), content: vi.fn() }));
vi.mock('@client/app/contexts/ApiContext', () => ({ api: { get: h.get } }));
vi.mock('@client/app/utils/filesAPICalls', () => ({
  getFabFileByIdFromServer: h.byId,
  getFabFileNameByIdFromServer: vi.fn(),
}));
vi.mock('@client/app/utils/fabFileUtils', () => ({ getContentFromFabfile: h.content }));

import { useGetFabFileContent } from './fabFileQueries';

const file = { id: 'f1', mimeType: 'text/markdown', filePath: 'old/key' } as IFabFileDocument;
const read = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return renderHook(() => useGetFabFileContent(file), { wrapper });
};

describe('useGetFabFileContent link lookup', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.content.mockImplementation(async ({ fileUrl }: { fileUrl?: string }) => `text at ${fileUrl}`);
  });

  it('asks for the file by id when its cached storage key no longer resolves', async () => {
    h.get.mockResolvedValue({ data: { urls: [null] } });
    h.byId.mockResolvedValue({ id: 'f1', fileUrl: 'https://files.test/new' });

    const { result } = read();

    await waitFor(() => expect(result.current.data).toBe('text at https://files.test/new'));
    expect(h.byId).toHaveBeenCalledExactlyOnceWith('f1');
  });

  it('makes no second request when the key resolves', async () => {
    h.get.mockResolvedValue({ data: { urls: ['https://files.test/live'] } });

    const { result } = read();

    await waitFor(() => expect(result.current.data).toBe('text at https://files.test/live'));
    expect(h.byId).not.toHaveBeenCalled();
  });

  it('refreshes the file when the signed link became stale after lookup', async () => {
    h.get.mockResolvedValue({ data: { urls: ['https://files.test/retired'] } });
    h.byId.mockResolvedValue({ id: 'f1', mimeType: 'text/markdown', fileUrl: 'https://files.test/new' });
    h.content.mockRejectedValueOnce(
      Object.assign(new Error('Retired URL'), { isAxiosError: true, response: { status: 404 } })
    );

    const { result } = read();

    await waitFor(() => expect(result.current.data).toBe('text at https://files.test/new'));
    expect(h.byId).toHaveBeenCalledExactlyOnceWith('f1', expect.any(AbortSignal));
  });

  it('stops asking for the link once the reader closes', async () => {
    h.get.mockResolvedValue({ data: { urls: ['https://files.test/new'] } });
    h.byId.mockResolvedValue({ id: 'f1', mimeType: 'text/markdown', moderationStatus: 'scanning' });
    h.content.mockRejectedValue(
      Object.assign(new Error('Not ready'), { isAxiosError: true, response: { status: 404 } })
    );

    const { unmount } = read();
    await waitFor(() => expect(h.byId).toHaveBeenCalledOnce());
    unmount();
    await new Promise(resolve => setTimeout(resolve, 1_200));

    expect(h.byId).toHaveBeenCalledOnce();
  });
});
