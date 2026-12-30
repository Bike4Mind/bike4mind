import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@client/app/contexts/ApiContext', () => ({ api: { get: h.get } }));

import { billingAccountHeaders } from '@client/app/components/Credits/billingAccountHeader';
import { useSelectedAccount } from '@client/app/components/Credits/selectedAccountStore';
import { useMusicModels } from './musicGenerations';
import { useImageModels } from './studioImageJobs';
import { MODEL_CATALOG_QUERY_KEY } from './useModelInfo';
import { useVideoModels } from './videoGenerations';

const select = (id: string, personal: boolean) =>
  useSelectedAccount.getState().setSelectedAccount({ id, name: id, personal, credits: 1 });

afterEach(() => useSelectedAccount.getState().setSelectedAccount(null));

it.each([
  ['image', useImageModels],
  ['video', useVideoModels],
  ['music', useMusicModels],
])('the %s model list follows the selected account', async (kind, useModels) => {
  h.get.mockImplementation(async () => ({ data: { models: [Object.values(billingAccountHeaders())[0] ?? 'none'] } }));
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  const { result } = renderHook(() => useModels(), { wrapper });
  await waitFor(() => expect(result.current.data).toEqual(['none']));

  act(() => select('user-1', true));
  await waitFor(() => expect(result.current.data).toEqual(['personal']));
  act(() => select('org-1', false));
  await waitFor(() => expect(result.current.data).toEqual(['org-1']));

  const underCatalog = queryClient.getQueryCache().findAll({ queryKey: MODEL_CATALOG_QUERY_KEY });
  expect(underCatalog).toHaveLength(kind === 'image' ? 3 : 0);
});
