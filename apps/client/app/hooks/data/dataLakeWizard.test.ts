import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, waitFor as rtlWaitFor, act } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { dataLakeKeys } from '@client/app/hooks/data/dataLakeKeys';

// renderHook mounts no DOM for waitFor's MutationObserver to watch, so every retry waits out the
// full poll interval; 50ms by default, which dominated this file's run time.
const waitFor: typeof rtlWaitFor = (callback, options) => rtlWaitFor(callback, { interval: 5, ...options });

/**
 * Regression coverage for the batch upload orchestration: the offline fail-fast +
 * retry affordance, error classification (validation vs network vs upload vs server),
 * and the rollback of orphan state (lake / FabFiles / batch) when an upload fails (#816).
 */

const { toastMock, apiPost, apiPut, apiDelete, uploadFileToUrlMock, subscribeToAction, logEvent } = vi.hoisted(() => ({
  logEvent: vi.fn(),
  toastMock: { error: vi.fn(), success: vi.fn(), warning: vi.fn() },
  apiPost: vi.fn(),
  apiPut: vi.fn(() => Promise.resolve({ data: {} })),
  apiDelete: vi.fn(() => Promise.resolve({ data: {} })),
  uploadFileToUrlMock: vi.fn(() => Promise.resolve()),
  subscribeToAction: vi.fn(() => () => {}),
}));

vi.mock('sonner', () => ({ toast: toastMock }));
vi.mock('@client/app/hooks/data/analytics', () => ({ useLogEvent: () => ({ mutate: logEvent }) }));
vi.mock('@client/app/contexts/ApiContext', () => ({
  api: { post: apiPost, put: apiPut, delete: apiDelete },
}));
// The upload transport (auth-routing self-host vs S3) lives here; mock it so a test
// can make individual file PUTs succeed or fail deterministically.
vi.mock('@client/app/utils/uploadFileToUrl', () => ({ uploadFileToUrl: uploadFileToUrlMock }));
vi.mock('@client/app/contexts/WebsocketContext', () => ({
  useWebsocket: () => ({ subscribeToAction }),
}));
// Create mode reads the active org and refreshes the gears after the first upload -
// both reached only once a test runs past the offline short-circuit.
vi.mock('@client/app/hooks/data/dataLakes', () => ({ activeOrgId: () => undefined }));
vi.mock('@client/app/hooks/useGearsStatus', () => ({ invalidateGearsStatusWhileLocked: () => {} }));

import {
  useBatchUpload,
  useBatchProgressListener,
  useCreateLakeFromDrive,
  useDataLakeBatchCompletionSync,
} from './dataLakeWizard';
import { slugifyDataLakeName } from '@bike4mind/common';
import { useDataLakeWizardStore } from '@client/app/stores/useDataLakeWizardStore';
import { useUser } from '@client/app/contexts/UserContext';
import type { DataLakeStatus, IUserDocument } from '@bike4mind/common';

const mountHook = <T>(hook: () => T) => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) =>
    React.createElement(QueryClientProvider, { client: queryClient }, children);
  return renderHook(hook, { wrapper });
};

const mountBatchUpload = () => mountHook(useBatchUpload);

const seedWizardFile = () =>
  useDataLakeWizardStore.setState({
    targetLake: null,
    config: {
      name: 'Test Lake',
      description: '',
      tagPrefix: 'test:',
      requiredUserTag: '',
      requiredEntitlement: '',
      conflictResolution: 'skip',
    },
    allFiles: [
      {
        file: new File(['contents'], 'a.txt', { type: 'text/plain' }),
        relativePath: 'a.txt',
        size: 8,
        type: 'text/plain',
        excluded: false,
        isDuplicate: false,
      },
    ],
  });

type SeedOpts = { names?: string[]; targetLake?: { id: string; slug: string; status?: DataLakeStatus } | null };

const seedWizard = ({ names = ['a.txt'], targetLake = null }: SeedOpts = {}) =>
  useDataLakeWizardStore.setState({
    targetLake,
    config: {
      name: 'Test Lake',
      description: '',
      tagPrefix: 'test:',
      requiredUserTag: '',
      requiredEntitlement: '',
      conflictResolution: 'skip',
    },
    allFiles: names.map(name => ({
      file: new File(['contents'], name, { type: 'text/plain' }),
      relativePath: name,
      size: 8,
      type: 'text/plain',
      excluded: false,
      isDuplicate: false,
    })),
  });

// Route apiPost by URL: create lake -> lake1, create batch -> batch1, presign ->
// one descriptor per requested file (fileId = "id-<name>"), everything else -> ok.
const installApiPostRouter = () =>
  apiPost.mockImplementation((url: string, body?: { files?: { fileName: string }[] }) => {
    if (url === '/api/data-lakes') return Promise.resolve({ data: { id: 'lake1', slug: 'my-lake' } });
    if (url === '/api/data-lakes/batches') return Promise.resolve({ data: { id: 'batch1' } });
    if (url === '/api/files/generate-presigned-urls-batch') {
      const files = (body?.files ?? []).map(f => ({
        fileId: `id-${f.fileName}`,
        fileKey: `key-${f.fileName}`,
        url: `https://s3.example.com/${f.fileName}`,
        fileName: f.fileName,
      }));
      return Promise.resolve({ data: { files } });
    }
    return Promise.resolve({ data: { success: true } });
  });

const deleteCalledWith = (url: string) => apiDelete.mock.calls.some(([u]) => u === url);
const postCall = (url: string) => apiPost.mock.calls.find(([u]) => u === url);
const putCall = (url: string) => apiPut.mock.calls.find(([u]) => u === url);

describe('useBatchUpload onError', () => {
  beforeEach(() => {
    apiPost.mockReset();
    toastMock.error.mockClear();
    toastMock.warning.mockClear();
    apiPut.mockClear();
    apiDelete.mockClear();
    uploadFileToUrlMock.mockReset();
    uploadFileToUrlMock.mockResolvedValue(undefined);
    useDataLakeWizardStore.getState().resetWizard();
  });

  it('declares the actual uploaded bytes when the wizard size snapshot is stale', async () => {
    installApiPostRouter();
    seedWizardFile();
    const [wizardFile] = useDataLakeWizardStore.getState().allFiles;
    useDataLakeWizardStore.setState({ allFiles: [{ ...wizardFile, size: 999 }] });

    const { result } = mountBatchUpload();
    await act(async () => {
      await result.current.mutateAsync();
    });

    expect(apiPost).toHaveBeenCalledWith(
      '/api/files/generate-presigned-urls-batch',
      expect.objectContaining({
        files: [expect.objectContaining({ fileSize: wizardFile.file.size })],
      })
    );
    expect(uploadFileToUrlMock).toHaveBeenCalledWith(expect.any(String), wizardFile.file, wizardFile.file.type);
  });

  it('fails fast without ever calling the API when navigator.onLine is false', async () => {
    // Regression: previously the mutation's only defense against being offline was
    // whatever axios/the browser did with a timeout-less request - which, per manual
    // testing with DevTools "Offline", can hang indefinitely rather than reject,
    // leaving "Start Upload" spinning forever. The upfront navigator.onLine check
    // must short-circuit before any network call is attempted.
    const onLineSpy = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    seedWizardFile();

    const { result } = mountBatchUpload();
    act(() => {
      result.current.mutate();
    });

    await waitFor(() => expect(toastMock.error).toHaveBeenCalledTimes(1));

    expect(apiPost).not.toHaveBeenCalled();
    const [message] = toastMock.error.mock.calls[0] as [string];
    expect(message).toBe('No internet connection. Check your network and try again.');
    expect(result.current.isPending).toBe(false);

    onLineSpy.mockRestore();
  });

  it('shows a friendly offline message with a retry action when the network is unreachable', async () => {
    apiPost.mockRejectedValue({ isAxiosError: true, code: 'ERR_NETWORK', message: 'Network Error' });
    seedWizardFile();

    const { result } = mountBatchUpload();
    act(() => {
      result.current.mutate();
    });

    await waitFor(() => expect(toastMock.error).toHaveBeenCalledTimes(1));

    const [message, opts] = toastMock.error.mock.calls[0] as [
      string,
      { action: { label: string; onClick: () => void } },
    ];
    expect(message).toBe('No internet connection. Check your network and try again.');
    expect(opts.action.label).toBe('Retry');

    // The wizard's uploadProgress reflects the same friendly message, since the
    // wizard can still be showing the Configure step (setStep('upload') never ran).
    expect(useDataLakeWizardStore.getState().uploadProgress.status).toBe('error');
    expect(useDataLakeWizardStore.getState().uploadProgress.errorKind).toBe('network');
    expect(useDataLakeWizardStore.getState().uploadProgress.errorMessage).toBe(message);
  });

  it('translates a 422 into a friendly validation message and never surfaces raw zod text', async () => {
    // The server returns formatZodError text on a 422; it must not reach the UI.
    const rawZod = 'Validation error: String must contain at least 2 character(s) at "slug"';
    apiPost.mockRejectedValue({ isAxiosError: true, response: { status: 422, data: { error: rawZod } } });
    seedWizardFile();
    // A name that slugifies to a single char is what actually trips slug.min(2) server-side.
    useDataLakeWizardStore.getState().setConfig({ name: 'A' });

    const { result } = mountBatchUpload();
    act(() => {
      result.current.mutate();
    });

    await waitFor(() => expect(toastMock.error).toHaveBeenCalledTimes(1));

    const progress = useDataLakeWizardStore.getState().uploadProgress;
    expect(progress.status).toBe('error');
    expect(progress.errorKind).toBe('validation');
    expect(progress.errorMessage).toBe(
      'The data lake name needs at least 2 Latin letters (a-z) or digits for its URL slug. Letters from other scripts are left out of the slug.'
    );
    expect(progress.errorMessage).not.toContain('zod');
    expect(progress.errorMessage).not.toBe(rawZod);
  });

  it('gives the Latin-letter message on a 422 for a name written only in another script', async () => {
    apiPost.mockRejectedValue({ isAxiosError: true, response: { status: 422, data: { error: 'Validation error' } } });
    seedWizardFile();
    // Japanese phrase: no a-z or 0-9, so the slug is empty.
    useDataLakeWizardStore.getState().setConfig({ name: '\u81ea\u8ee2\u8eca\u306e\u5951\u7d04\u66f8' });

    const { result } = mountBatchUpload();
    act(() => {
      result.current.mutate();
    });

    await waitFor(() => expect(toastMock.error).toHaveBeenCalledTimes(1));

    const progress = useDataLakeWizardStore.getState().uploadProgress;
    expect(progress.errorKind).toBe('validation');
    expect(progress.errorMessage).toContain('Latin letters (a-z) or digits');
  });

  it('translates a 422 for a blank-segment prefix into the specific field message', async () => {
    apiPost.mockRejectedValue({ isAxiosError: true, response: { status: 422, data: { error: 'Validation error' } } });
    seedWizardFile();
    useDataLakeWizardStore.getState().setConfig({ tagPrefix: 'legal::' });

    const { result } = mountBatchUpload();
    act(() => {
      result.current.mutate();
    });

    await waitFor(() => expect(toastMock.error).toHaveBeenCalledTimes(1));

    const progress = useDataLakeWizardStore.getState().uploadProgress;
    expect(progress.errorKind).toBe('validation');
    expect(progress.errorMessage).toBe(
      'The tag prefix has a blank ":" segment. Give every segment a visible character (e.g. "legal:" or "legal:contracts:").'
    );
  });

  it('translates a 422 for an over-long prefix into the specific field message', async () => {
    // Defence in depth for #1817: the wizard no longer lets this value reach the server, so a
    // 422 that still names the prefix must not degrade to the neutral "settings were rejected".
    apiPost.mockRejectedValue({ isAxiosError: true, response: { status: 422, data: { error: 'Validation error' } } });
    seedWizardFile();
    useDataLakeWizardStore.getState().setConfig({ tagPrefix: 'triage-router-dry-run-test-ken-delete-after:' });

    const { result } = mountBatchUpload();
    act(() => {
      result.current.mutate();
    });

    await waitFor(() => expect(toastMock.error).toHaveBeenCalledTimes(1));

    const progress = useDataLakeWizardStore.getState().uploadProgress;
    expect(progress.errorKind).toBe('validation');
    expect(progress.errorMessage).toBe(
      'The tag prefix is too long. Use 30 characters or fewer, including the trailing ":".'
    );
  });

  // The classifier is the third mirror of the same rules and has to judge the same submitted
  // form: reading the raw field turns " legal:  " into " legal:  :" and blames a blank
  // segment on the one surface whose entire job is naming the real culprit.
  it('does not blame a blank segment for a prefix that is merely whitespace-padded', async () => {
    apiPost.mockRejectedValue({ isAxiosError: true, response: { status: 422, data: { error: 'Validation error' } } });
    seedWizardFile();
    useDataLakeWizardStore.getState().setConfig({ tagPrefix: '  legal:  ' });

    const { result } = mountBatchUpload();
    act(() => {
      result.current.mutate();
    });

    await waitFor(() => expect(toastMock.error).toHaveBeenCalledTimes(1));

    const progress = useDataLakeWizardStore.getState().uploadProgress;
    expect(progress.errorMessage).not.toMatch(/blank/i);
    expect(progress.errorMessage).toBe('Your data lake settings were rejected. Review them and try again.');
  });

  it('classifies a 5xx as a server error', async () => {
    apiPost.mockRejectedValue({ isAxiosError: true, response: { status: 500, data: { error: 'boom' } } });
    seedWizardFile();

    const { result } = mountBatchUpload();
    act(() => {
      result.current.mutate();
    });

    await waitFor(() => expect(toastMock.error).toHaveBeenCalledTimes(1));

    const progress = useDataLakeWizardStore.getState().uploadProgress;
    expect(progress.errorKind).toBe('server');
    expect(progress.errorMessage).toBe('The server ran into a problem. Please try again in a moment.');
  });

  it('moves a lake-cap refusal off Configure to the final Upload error state, with no Retry', async () => {
    apiPost.mockRejectedValue({
      isAxiosError: true,
      message: 'Request failed with status code 403',
      response: {
        status: 403,
        data: { error: 'You have reached the limit of 1 data lake per account.', code: 'DATA_LAKE_LIMIT_REACHED' },
      },
    });
    seedWizardFile();
    useDataLakeWizardStore.getState().setStep('config');

    const { result } = mountBatchUpload();
    act(() => {
      result.current.mutate();
    });

    await waitFor(() => expect(toastMock.error).toHaveBeenCalledTimes(1));
    const { step, uploadProgress } = useDataLakeWizardStore.getState();
    expect(step).toBe('upload');
    expect(uploadProgress).toMatchObject({ status: 'error', errorKind: 'entitlement' });
    expect(toastMock.error.mock.calls[0][1]).toMatchObject({ action: undefined });
  });

  it('surfaces the server message for a non-422 4xx instead of axios default text', async () => {
    // The EnableDataLakes feature gate 403s with a curated message; showing
    // "Request failed with status code 403" instead would be a downgrade. Only 422
    // carries validator text, so other 4xx bodies are safe to display.
    apiPost.mockRejectedValue({
      isAxiosError: true,
      message: 'Request failed with status code 403',
      response: { status: 403, data: { error: 'Feature not available', code: 'FEATURE_DISABLED' } },
    });
    seedWizardFile();

    const { result } = mountBatchUpload();
    act(() => {
      result.current.mutate();
    });

    await waitFor(() => expect(toastMock.error).toHaveBeenCalledTimes(1));

    const progress = useDataLakeWizardStore.getState().uploadProgress;
    expect(progress.errorKind).toBe('server');
    expect(progress.errorMessage).toBe('Feature not available');
  });

  it('reports errorKind "upload" when every file fails to PUT', async () => {
    // The lake and batch are created fine; every PUT then fails. #816 rolls the empty
    // lake back and throws, so onError classifies it as a transport ('upload') problem -
    // not a config/validation one - and shows the retry-able upload message.
    apiPost.mockImplementation((url: string) => {
      if (url === '/api/data-lakes') return Promise.resolve({ data: { id: 'lake-1' } });
      if (url === '/api/data-lakes/batches') return Promise.resolve({ data: { id: 'batch-1' } });
      if (url === '/api/files/generate-presigned-urls-batch') {
        return Promise.resolve({
          data: { files: [{ fileId: 'f1', fileKey: 'k1', url: 'https://upload.example/f1', fileName: 'a.txt' }] },
        });
      }
      return Promise.resolve({ data: {} });
    });
    // Every presigned PUT fails (network blocked / CSP), which is the reported case.
    uploadFileToUrlMock.mockRejectedValue(new Error('blocked'));
    seedWizardFile();

    const { result } = mountBatchUpload();
    act(() => {
      result.current.mutate();
    });

    await waitFor(() => expect(useDataLakeWizardStore.getState().uploadProgress.status).toBe('error'));

    const progress = useDataLakeWizardStore.getState().uploadProgress;
    expect(progress.errorKind).toBe('upload');
    expect(progress.failedFiles).toBe(1);
    expect(progress.errorMessage).toBe(
      'None of the files could be uploaded. This is usually a network or connection issue, not your data lake settings. Please try again.'
    );
  });

  it('sends only the folder tag with each file - AI categories are applied post-upload', async () => {
    // Regression: AI tag suggestion now runs as a background job after upload, never at
    // upload time, so the per-file tags sent here must never include anything beyond the
    // source-folder tag regardless of whether the user opted into AI tagging.
    apiPost.mockImplementation((url: string) => {
      if (url === '/api/files/generate-presigned-urls-batch') return Promise.resolve({ data: { files: [] } });
      return Promise.resolve({ data: { id: 'id-1' } });
    });
    seedWizardFile();
    useDataLakeWizardStore.setState({
      allFiles: [
        {
          file: new File(['contents'], 'vendor.pdf', { type: 'application/pdf' }),
          relativePath: 'root/legal/vendor.pdf',
          size: 8,
          type: 'application/pdf',
          excluded: false,
          isDuplicate: false,
        },
      ],
      optionalSteps: { preview: false, taxonomy: true },
    });

    const { result } = mountBatchUpload();
    act(() => {
      result.current.mutate();
    });

    await waitFor(() =>
      expect(apiPost).toHaveBeenCalledWith('/api/files/generate-presigned-urls-batch', expect.anything())
    );

    const presign = apiPost.mock.calls.find(([url]) => url === '/api/files/generate-presigned-urls-batch');
    const tagNames = (presign?.[1] as { files: { tags: { name: string }[] }[] }).files[0].tags.map(t => t.name);
    expect(tagNames).toEqual(['test:legal']);
  });

  it('passes wantsTaxonomy to batch creation when opted in, never in append mode', async () => {
    apiPost.mockImplementation((url: string) => {
      if (url === '/api/files/generate-presigned-urls-batch') return Promise.resolve({ data: { files: [] } });
      return Promise.resolve({ data: { id: 'id-1' } });
    });
    seedWizardFile();
    useDataLakeWizardStore.setState({ optionalSteps: { preview: false, taxonomy: true } });

    const { result } = mountBatchUpload();
    act(() => {
      result.current.mutate();
    });

    await waitFor(() => expect(apiPost).toHaveBeenCalledWith('/api/data-lakes/batches', expect.anything()));
    const batchCall = apiPost.mock.calls.find(([url]) => url === '/api/data-lakes/batches');
    expect((batchCall?.[1] as { wantsTaxonomy: boolean }).wantsTaxonomy).toBe(true);
  });

  it('invalidates the active-batches list as soon as the batch record exists, not after the whole upload finishes', async () => {
    // onUploadComplete only fires once every file has uploaded, well past the idle poll's 60s.
    apiPost.mockImplementation((url: string) => {
      if (url === '/api/files/generate-presigned-urls-batch') return Promise.resolve({ data: { files: [] } });
      return Promise.resolve({ data: { id: 'id-1' } });
    });
    seedWizardFile();

    const invalidateSpy = vi.spyOn(QueryClient.prototype, 'invalidateQueries').mockResolvedValue(undefined);
    const { result } = mountBatchUpload();
    act(() => {
      result.current.mutate();
    });

    const invalidatedKeys = () =>
      invalidateSpy.mock.calls.map(([arg]) => JSON.stringify((arg as { queryKey?: unknown })?.queryKey));
    const activeBatchesKey = JSON.stringify(dataLakeKeys.activeBatches);

    await waitFor(() => expect(invalidatedKeys().filter(k => k === activeBatchesKey)).toHaveLength(1));

    invalidateSpy.mockRestore();
  });

  it('retrying via the toast action re-invokes the upload', async () => {
    apiPost.mockRejectedValue({ isAxiosError: true, code: 'ERR_NETWORK', message: 'Network Error' });
    seedWizardFile();

    const { result } = mountBatchUpload();
    act(() => {
      result.current.mutate();
    });
    await waitFor(() => expect(toastMock.error).toHaveBeenCalledTimes(1));

    const opts = toastMock.error.mock.calls[0][1] as { action: { onClick: () => void } };
    apiPost.mockClear();
    act(() => opts.action.onClick());

    await waitFor(() => expect(apiPost).toHaveBeenCalledTimes(1));
  });
});

describe('useBatchUpload lake targeting', () => {
  beforeEach(() => {
    apiPost.mockReset();
    apiPut.mockClear();
    apiDelete.mockClear();
    uploadFileToUrlMock.mockReset();
    uploadFileToUrlMock.mockResolvedValue(undefined);
    useDataLakeWizardStore.getState().resetWizard();
  });

  const presignedLakeRef = () =>
    (postCall('/api/files/generate-presigned-urls-batch')?.[1] as { dataLakeSlug: string }).dataLakeSlug;

  it('uploads into the lake it just created, not the lake the name slugifies to', async () => {
    // The server disambiguates a colliding slug, so a name-derived slug can resolve to a
    // lake that already existed - another user's, for an admin who may write to it. Only
    // the id the create call returned identifies the new lake.
    apiPost.mockImplementation((url: string) => {
      if (url === '/api/data-lakes') return Promise.resolve({ data: { id: 'lake1', slug: 'test-lake-1' } });
      if (url === '/api/data-lakes/batches') return Promise.resolve({ data: { id: 'batch1' } });
      if (url === '/api/files/generate-presigned-urls-batch') return Promise.resolve({ data: { files: [] } });
      return Promise.resolve({ data: { success: true } });
    });
    seedWizard();

    const { result } = mountBatchUpload();
    act(() => {
      result.current.mutate();
    });

    await waitFor(() =>
      expect(apiPost).toHaveBeenCalledWith('/api/files/generate-presigned-urls-batch', expect.anything())
    );

    expect(presignedLakeRef()).toBe('lake1');
    expect(presignedLakeRef()).not.toBe(slugifyDataLakeName(useDataLakeWizardStore.getState().config.name));
    expect(presignedLakeRef()).toBe((postCall('/api/data-lakes/batches')?.[1] as { dataLakeId: string }).dataLakeId);
  });

  it('uploads into the target lake in append mode', async () => {
    installApiPostRouter();
    seedWizard({ targetLake: { id: 'existing1', slug: 'existing-slug' } });

    const { result } = mountBatchUpload();
    act(() => {
      result.current.mutate();
    });

    await waitFor(() =>
      expect(apiPost).toHaveBeenCalledWith('/api/files/generate-presigned-urls-batch', expect.anything())
    );

    expect(presignedLakeRef()).toBe('existing1');
  });

  /**
   * #3222: the Complete screen discloses a non-serving lake by reading `uploadProgress.lakeStatus`.
   * Asserted on the STORE, not on createWizardLake's return value - a status that is read from the
   * response but never reaches the store leaves the screen exactly as silent as before, and a
   * component test that seeds `lakeStatus` by hand would still pass.
   */
  it('records the created lake status, so the Complete screen can disclose a draft', async () => {
    apiPut.mockResolvedValue({ data: { success: true } });
    installApiPostRouter();
    apiPost.mockImplementation((url: string, body?: { files?: { fileName: string }[] }) => {
      if (url === '/api/data-lakes') return Promise.resolve({ data: { id: 'lake1', status: 'draft' } });
      if (url === '/api/data-lakes/batches') return Promise.resolve({ data: { id: 'batch1' } });
      if (url === '/api/files/generate-presigned-urls-batch') {
        const files = (body?.files ?? []).map(f => ({
          fileId: `id-${f.fileName}`,
          fileKey: `key-${f.fileName}`,
          url: `https://s3.example.com/${f.fileName}`,
          fileName: f.fileName,
        }));
        return Promise.resolve({ data: { files } });
      }
      return Promise.resolve({ data: { success: true } });
    });
    seedWizard();

    const { result } = mountBatchUpload();
    act(() => {
      result.current.mutate();
    });

    // Asserted at 'complete', the state the screen actually renders - not at the moment the status
    // is written. The run sets `lakeStatus` early and flips to 'complete' later, so a setter that
    // replaced rather than merged would still pass a mid-flight assertion and ship a silent screen.
    await waitFor(() => expect(useDataLakeWizardStore.getState().uploadProgress.status).toBe('complete'));
    expect(useDataLakeWizardStore.getState().uploadProgress.lakeStatus).toBe('draft');
  });

  // Append mode never calls create, so the status has to come off the target lake - otherwise adding
  // files to a draft lake reports success and discloses nothing.
  it('records the target lake status in append mode', async () => {
    apiPut.mockResolvedValue({ data: { success: true } });
    installApiPostRouter();
    seedWizard({ targetLake: { id: 'existing1', slug: 'existing-slug', status: 'draft' } });

    const { result } = mountBatchUpload();
    act(() => {
      result.current.mutate();
    });

    await waitFor(() => expect(useDataLakeWizardStore.getState().uploadProgress.status).toBe('complete'));
    expect(useDataLakeWizardStore.getState().uploadProgress.lakeStatus).toBe('draft');
    expect(postCall('/api/data-lakes')).toBeUndefined();
  });
});

describe('useBatchUpload rollback (#816)', () => {
  beforeEach(() => {
    apiPost.mockReset();
    apiPut.mockReset().mockResolvedValue({ data: { success: true } });
    apiDelete.mockReset().mockResolvedValue({ data: { success: true } });
    uploadFileToUrlMock.mockReset().mockResolvedValue(undefined);
    toastMock.error.mockClear();
    toastMock.success.mockClear();
    toastMock.warning.mockClear();
    installApiPostRouter();
    useDataLakeWizardStore.getState().resetWizard();
  });

  it('total failure (create mode): archives the new lake, marks the batch failed, no success', async () => {
    uploadFileToUrlMock.mockRejectedValue(new Error('PUT failed'));
    seedWizard({ names: ['a.txt'] });

    const { result } = mountBatchUpload();
    act(() => result.current.mutate());
    await waitFor(() => expect(result.current.isError).toBe(true));

    // Empty new lake archived (cascade cancels the batch and soft-archives its FabFiles).
    expect(deleteCalledWith('/api/data-lakes/lake1')).toBe(true);
    // Batch driven to a terminal 'failed' state, not left mid-flight.
    expect(putCall('/api/data-lakes/batches/batch1')?.[1]).toMatchObject({ status: 'failed' });
    // upload-complete IS called here, but only to soft-delete the orphan FabFiles before the
    // archive sweeps them (see deleteFailedUploadOrphans). "Closing out as if the upload landed"
    // is the completion accounting - failedFiles/failedFileNames - and that must not be resent:
    // the PUT above already stamped it, and upload-complete would $inc it a second time.
    expect(postCall('/api/data-lakes/batches/upload-complete')?.[1]).toEqual({
      batchId: 'batch1',
      failedFileIds: ['id-a.txt'],
    });
    expect(toastMock.success).not.toHaveBeenCalled();
  });

  it('total failure (append mode): keeps the user lake, reconciles via upload-complete', async () => {
    uploadFileToUrlMock.mockRejectedValue(new Error('PUT failed'));
    seedWizard({ names: ['a.txt'], targetLake: { id: 'existing', slug: 'existing-slug' } });

    const { result } = mountBatchUpload();
    act(() => result.current.mutate());
    await waitFor(() => expect(result.current.isError).toBe(true));

    // Append mode never creates a lake...
    expect(postCall('/api/data-lakes')).toBeUndefined();
    // ...and never deletes the user's existing lake.
    expect(deleteCalledWith('/api/data-lakes/existing')).toBe(false);
    // Orphan FabFiles + failure accounting + terminalization go through upload-complete
    // (server-side), which deletes the orphans and finalizes the batch.
    expect(postCall('/api/data-lakes/batches/upload-complete')?.[1]).toMatchObject({
      batchId: 'batch1',
      failedFiles: 1,
      failedFileIds: ['id-a.txt'],
    });
  });

  it('partial failure: keeps the lake, hands the failed file to upload-complete', async () => {
    // a.txt uploads, b.txt fails.
    uploadFileToUrlMock.mockImplementation((url: string) =>
      url.endsWith('b.txt') ? Promise.reject(new Error('PUT failed')) : Promise.resolve()
    );
    seedWizard({ names: ['a.txt', 'b.txt'] });

    const { result } = mountBatchUpload();
    act(() => result.current.mutate());
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    // Lake kept - it has a real file.
    expect(deleteCalledWith('/api/data-lakes/lake1')).toBe(false);
    // The failed file's orphan FabFile id, its name, and the failure count all go to
    // upload-complete, which deletes the orphan and satisfies completion math server-side
    // (no separate, swallow-prone client delete; no stuck 'processing' batch).
    expect(postCall('/api/data-lakes/batches/upload-complete')?.[1]).toMatchObject({
      batchId: 'batch1',
      failedFiles: 1,
      failedFileNames: ['b.txt'],
      failedFileIds: ['id-b.txt'],
    });
    expect(toastMock.warning).toHaveBeenCalled();
  });

  it('later-chunk presign failure does NOT strand already-uploaded files (multi-chunk)', async () => {
    // Two chunks (BATCH_CHUNK_SIZE = 100): chunk 1 (f0..f99) uploads fine; chunk 2's
    // presign (f100) rejects. This used to throw mid-loop and tear the lake down as a
    // "total failure", stranding the 100 uploaded files - the batch must instead be a
    // partial success with the lake kept.
    const names = Array.from({ length: 101 }, (_, i) => `f${i}.txt`);
    apiPost.mockImplementation((url: string, body?: { files?: { fileName: string }[] }) => {
      if (url === '/api/data-lakes') return Promise.resolve({ data: { id: 'lake1' } });
      if (url === '/api/data-lakes/batches') return Promise.resolve({ data: { id: 'batch1' } });
      if (url === '/api/files/generate-presigned-urls-batch') {
        const files = body?.files ?? [];
        if (files.some(f => f.fileName === 'f100.txt')) return Promise.reject(new Error('presign 500'));
        return Promise.resolve({
          data: {
            files: files.map(f => ({
              fileId: `id-${f.fileName}`,
              fileKey: 'k',
              url: `https://s3/${f.fileName}`,
              fileName: f.fileName,
            })),
          },
        });
      }
      return Promise.resolve({ data: { success: true } });
    });
    seedWizard({ names });

    const { result } = mountBatchUpload();
    act(() => result.current.mutate());
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    // The lake is kept (100 files landed), not archived as a total failure.
    expect(deleteCalledWith('/api/data-lakes/lake1')).toBe(false);
    // The failed chunk's one file is accounted (no fileId - presign never created it).
    expect(postCall('/api/data-lakes/batches/upload-complete')?.[1]).toMatchObject({
      batchId: 'batch1',
      failedFiles: 1,
    });
  });

  it.each([
    [429, 'You have 250 uploads in progress (limit 250). Wait for them to finish, then try again.'],
    [503, 'The server ran into a problem. Please try again in a moment.'],
  ])('surfaces a later-chunk HTTP %i refusal while retaining uploaded files', async (status, message) => {
    const names = Array.from({ length: 101 }, (_, index) => `f${index}.txt`);
    const route = apiPost.getMockImplementation()!;
    apiPost.mockImplementation((url: string, body?: { files?: { fileName: string }[] }) => {
      if (url === '/api/files/generate-presigned-urls-batch' && body?.files?.[0]?.fileName === 'f100.txt') {
        return Promise.reject({
          isAxiosError: true,
          response: { status, data: { code: 'pending_upload_limit', error: message } },
        });
      }
      return route(url, body);
    });
    seedWizard({ names });

    const { result } = mountBatchUpload();
    await act(async () => {
      await result.current.mutateAsync();
    });

    expect(toastMock.warning).toHaveBeenCalledWith(message, { duration: 10000 });
    expect(uploadFileToUrlMock).toHaveBeenCalledTimes(100);
    expect(deleteCalledWith('/api/data-lakes/lake1')).toBe(false);
    expect(postCall('/api/data-lakes/batches/upload-complete')?.[1]).toMatchObject({
      batchId: 'batch1',
      failedFiles: 1,
      failedFileNames: ['f100.txt'],
    });
    expect(useDataLakeWizardStore.getState().uploadProgress.status).toBe('complete');
  });

  // The server's Retry-After is when its oldest slot is abandoned (~1800s), so the client backs off
  // 5/10/20s capped by the header, and does not retry a refusal that carries none.
  it.each([
    ['0', 1, 2, 0],
    ['1800', 2, 3, 0],
    ['1800', Infinity, 4, 1],
    ['soon', Infinity, 1, 1],
    [undefined, Infinity, 1, 1],
  ])(
    'presign refused with Retry-After %s (%s refusals) is attempted %i time(s)',
    async (retryAfter, refusals, attempts, failed) => {
      const route = apiPost.getMockImplementation()!;
      let refused = 0;
      apiPost.mockImplementation((url: string, body?: { files?: { fileName: string }[] }) => {
        if (url === '/api/files/generate-presigned-urls-batch' && refused < refusals) {
          refused++;
          return Promise.reject({
            isAxiosError: true,
            response: {
              status: 429,
              data: { code: 'pending_upload_limit', error: 'busy' },
              headers: retryAfter === undefined ? {} : { 'retry-after': retryAfter },
            },
          });
        }
        return route(url, body);
      });
      seedWizard({ names: ['a.txt', 'b.txt'] });

      const { result } = mountBatchUpload();
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        await act(async () => {
          const upload = result.current.mutateAsync().catch(() => undefined);
          await vi.advanceTimersByTimeAsync(60_000);
          await upload;
        });
      } finally {
        vi.useRealTimers();
      }

      const presigns = apiPost.mock.calls.filter(([url]) => url === '/api/files/generate-presigned-urls-batch');
      expect(presigns).toHaveLength(attempts);
      expect(uploadFileToUrlMock).toHaveBeenCalledTimes(2 - failed * 2);
    }
  );

  it('keeps the HTTP refusal when an earlier chunk failed without a response', async () => {
    const names = Array.from({ length: 201 }, (_, index) => `f${index}.txt`);
    const message = 'You have 250 uploads in progress (limit 250). Wait for them to finish, then try again.';
    const route = apiPost.getMockImplementation()!;
    apiPost.mockImplementation((url: string, body?: { files?: { fileName: string }[] }) => {
      if (url === '/api/files/generate-presigned-urls-batch') {
        const firstFileName = body?.files?.[0]?.fileName;
        if (firstFileName === 'f0.txt') {
          return Promise.reject({ isAxiosError: true, code: 'ERR_NETWORK', message: 'Network Error' });
        }
        if (firstFileName === 'f200.txt') {
          return Promise.reject({
            isAxiosError: true,
            response: { status: 429, data: { code: 'pending_upload_limit', error: message } },
          });
        }
      }
      return route(url, body);
    });
    seedWizard({ names });

    const { result } = mountBatchUpload();
    await act(async () => {
      await result.current.mutateAsync();
    });

    expect(toastMock.warning).toHaveBeenCalledWith(message, { duration: 10000 });
    expect(uploadFileToUrlMock).toHaveBeenCalledTimes(100);
    expect(deleteCalledWith('/api/data-lakes/lake1')).toBe(false);
    expect(postCall('/api/data-lakes/batches/upload-complete')?.[1]).toMatchObject({
      batchId: 'batch1',
      failedFiles: 101,
      failedFileNames: [...names.slice(0, 100), 'f200.txt'],
    });
    expect(useDataLakeWizardStore.getState().uploadProgress.status).toBe('complete');
  });

  it('batch-creation failure (create mode): setup-phase catch archives the new lake', async () => {
    // Exercises the outer !reconciled catch: the lake was created but creating the batch
    // throws before the outcome branch runs, so the catch (not the outcome branch) rolls
    // the empty lake back. batchId is unset here, so no status PUT fires.
    apiPost.mockImplementation((url: string) => {
      if (url === '/api/data-lakes') return Promise.resolve({ data: { id: 'lake1' } });
      if (url === '/api/data-lakes/batches') return Promise.reject(new Error('batch create 500'));
      return Promise.resolve({ data: { success: true } });
    });
    seedWizard({ names: ['a.txt'] });

    const { result } = mountBatchUpload();
    act(() => result.current.mutate());
    await waitFor(() => expect(result.current.isError).toBe(true));

    expect(deleteCalledWith('/api/data-lakes/lake1')).toBe(true);
    // Never reconciled through the outcome branch, so upload-complete is not called.
    expect(postCall('/api/data-lakes/batches/upload-complete')).toBeUndefined();
    expect(toastMock.success).not.toHaveBeenCalled();
  });

  it('a refused presign reports the server reason, not a network problem', async () => {
    // Every chunk 400ing (e.g. a stale bundle sending a reference the door now rejects) used to
    // surface "usually a network or connection issue" while tearing the lake down.
    apiPost.mockImplementation((url: string) => {
      if (url === '/api/data-lakes') return Promise.resolve({ data: { id: 'lake1' } });
      if (url === '/api/data-lakes/batches') return Promise.resolve({ data: { id: 'batch1' } });
      if (url === '/api/files/generate-presigned-urls-batch')
        return Promise.reject({
          isAxiosError: true,
          response: { status: 400, data: { error: 'This upload must name the data lake its batch belongs to' } },
        });
      return Promise.resolve({ data: { success: true } });
    });
    seedWizard({ names: ['a.txt'] });

    const { result } = mountBatchUpload();
    act(() => result.current.mutate());
    await waitFor(() => expect(result.current.isError).toBe(true));

    const progress = useDataLakeWizardStore.getState().uploadProgress;
    expect(progress.errorMessage).toBe('This upload must name the data lake its batch belongs to');
    expect(progress.errorMessage).not.toBe(
      'None of the files could be uploaded. This is usually a network or connection issue, not your data lake settings. Please try again.'
    );
  });

  it('keeps the friendly transport message when the presign failed with no HTTP response', async () => {
    // A timeout or abort carries no status, so rethrowing it would surface raw axios text
    // ("timeout of 30000ms exceeded") where the generic message is both friendlier and true.
    apiPost.mockImplementation((url: string) => {
      if (url === '/api/data-lakes') return Promise.resolve({ data: { id: 'lake1' } });
      if (url === '/api/data-lakes/batches') return Promise.resolve({ data: { id: 'batch1' } });
      if (url === '/api/files/generate-presigned-urls-batch')
        return Promise.reject({ isAxiosError: true, code: 'ECONNABORTED', message: 'timeout of 30000ms exceeded' });
      return Promise.resolve({ data: { success: true } });
    });
    seedWizard({ names: ['a.txt'] });

    const { result } = mountBatchUpload();
    act(() => result.current.mutate());
    await waitFor(() => expect(result.current.isError).toBe(true));

    const progress = useDataLakeWizardStore.getState().uploadProgress;
    expect(progress.errorKind).toBe('upload');
    expect(progress.errorMessage).toBe(
      'None of the files could be uploaded. This is usually a network or connection issue, not your data lake settings. Please try again.'
    );
  });

  it('presign failure (create mode): rolls back the lake and marks the batch failed', async () => {
    apiPost.mockImplementation((url: string) => {
      if (url === '/api/data-lakes') return Promise.resolve({ data: { id: 'lake1' } });
      if (url === '/api/data-lakes/batches') return Promise.resolve({ data: { id: 'batch1' } });
      if (url === '/api/files/generate-presigned-urls-batch') return Promise.reject(new Error('presign 500'));
      return Promise.resolve({ data: { success: true } });
    });
    seedWizard({ names: ['a.txt'] });

    const { result } = mountBatchUpload();
    act(() => result.current.mutate());
    await waitFor(() => expect(result.current.isError).toBe(true));

    expect(deleteCalledWith('/api/data-lakes/lake1')).toBe(true);
    expect(putCall('/api/data-lakes/batches/batch1')?.[1]).toMatchObject({ status: 'failed' });
    expect(toastMock.success).not.toHaveBeenCalled();
  });
});

describe('useBatchUpload storage limit', () => {
  const refreshUser = vi.fn(() => Promise.resolve());
  const setStorage = (currentStorageSize: number, storageLimitMb = 1) =>
    useUser.setState({
      currentUser: { currentStorageSize, storageLimit: storageLimitMb } as IUserDocument,
      refreshUser,
    });

  beforeEach(() => {
    apiPost.mockReset();
    toastMock.error.mockClear();
    useDataLakeWizardStore.getState().resetWizard();
  });

  afterEach(() => {
    useUser.setState({ currentUser: null });
    uploadFileToUrlMock.mockClear();
  });

  it('refuses before the lake is created when the files do not fit', async () => {
    installApiPostRouter();
    setStorage(1_000_000);
    seedWizardFile();

    const { result } = mountBatchUpload();
    act(() => {
      result.current.mutate();
    });

    await waitFor(() => expect(toastMock.error).toHaveBeenCalledTimes(1));
    expect(apiPost).not.toHaveBeenCalled();
    const progress = useDataLakeWizardStore.getState().uploadProgress;
    // Not 'validation': a storage refusal is not about the Name/Tag Prefix fields.
    expect(progress.errorKind).toBe('server');
    expect(progress.errorMessage).toMatch(/Free up at least 8 B/);
    expect(refreshUser).toHaveBeenCalled();
  });

  it('uploads when a fresh read shows files were freed since the cached usage', async () => {
    installApiPostRouter();
    setStorage(1_000_000);
    refreshUser.mockImplementationOnce(async () => {
      useUser.setState({ currentUser: { currentStorageSize: 0, storageLimit: 1 } as IUserDocument });
    });
    seedWizardFile();

    const { result } = mountBatchUpload();
    act(() => {
      result.current.mutate();
    });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(postCall('/api/data-lakes')).toBeDefined();
  });

  it('uploads as before when the files fit', async () => {
    installApiPostRouter();
    setStorage(0);
    seedWizardFile();

    const { result } = mountBatchUpload();
    act(() => {
      result.current.mutate();
    });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(postCall('/api/data-lakes')).toBeDefined();
  });

  it("shows the server's storage-limit refusal verbatim", async () => {
    installApiPostRouter();
    const router = apiPost.getMockImplementation()!;
    apiPost.mockImplementation((url: string, body?: unknown) =>
      url === '/api/files/generate-presigned-urls-batch'
        ? Promise.reject({
            isAxiosError: true,
            message: 'Request failed with status code 400',
            response: { status: 400, data: { error: 'File size exceeds storage limit' } },
          })
        : router(url, body)
    );
    seedWizardFile();

    const { result } = mountBatchUpload();
    act(() => {
      result.current.mutate();
    });

    await waitFor(() => expect(toastMock.error).toHaveBeenCalledTimes(1));
    expect(useDataLakeWizardStore.getState().uploadProgress.errorMessage).toBe('File size exceeds storage limit');
  });
});

/**
 * A retry after a total upload failure (create mode) used to always archive the new lake
 * and forget its id, so the retry's second `createWizardLake` call collided with the archived
 * lake's still-held tag prefix and the wizard reported it was blocked, with no visible lake to
 * delete. The fix remembers the archived lake and, when the retry's tag prefix hasn't changed,
 * restores and reuses it instead of creating a second one.
 */
describe('useBatchUpload retry reuse after a total upload failure', () => {
  beforeEach(() => {
    apiPost.mockReset();
    apiPut.mockReset().mockResolvedValue({ data: { success: true } });
    apiDelete.mockReset().mockResolvedValue({ data: { success: true } });
    uploadFileToUrlMock.mockReset();
    installApiPostRouter();
    useDataLakeWizardStore.getState().resetWizard();
  });

  it('a same-prefix retry restores and uploads into the lake the failed attempt archived', async () => {
    uploadFileToUrlMock.mockRejectedValue(new Error('PUT failed'));
    seedWizard({ names: ['a.txt'] });

    const { result } = mountBatchUpload();
    act(() => result.current.mutate());
    await waitFor(() => expect(result.current.isError).toBe(true));

    expect(deleteCalledWith('/api/data-lakes/lake1')).toBe(true);
    expect(useDataLakeWizardStore.getState().recoverableLake).toEqual({
      id: 'lake1',
      tagPrefix: 'test:',
      slug: 'my-lake',
      organizationId: undefined,
      platformLake: false,
    });

    // Retry: nothing about the config changed, only the upload itself now succeeds.
    apiPost.mockClear();
    uploadFileToUrlMock.mockReset().mockResolvedValue(undefined);
    act(() => result.current.mutate());
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    // No second create - the retry restored the archived lake instead.
    expect(postCall('/api/data-lakes')).toBeUndefined();
    expect(apiPost).toHaveBeenCalledWith('/api/data-lakes/lake1/lifecycle', { action: 'unarchive' });
    const presign = postCall('/api/files/generate-presigned-urls-batch');
    expect((presign?.[1] as { dataLakeSlug: string }).dataLakeSlug).toBe('lake1');
    // Files landed, so the lake is no longer held as a reuse candidate.
    expect(useDataLakeWizardStore.getState().recoverableLake).toBeNull();
  });

  /**
   * The archive sweeps the lake's members by meta-tag with no status filter, and the retry's
   * restore reverses exactly that set - so a 0-chunk orphan still live when the lake is archived
   * comes BACK as a member with no bytes. This asserts the request that prevents it, rather than
   * the store effect, because the request is the whole fix.
   */
  it('soft-deletes the failed files 0-chunk orphans server-side BEFORE archiving the lake', async () => {
    uploadFileToUrlMock.mockRejectedValue(new Error('PUT failed'));
    seedWizard({ names: ['a.txt', 'b.txt'] });

    const { result } = mountBatchUpload();
    act(() => result.current.mutate());
    await waitFor(() => expect(result.current.isError).toBe(true));

    const cleanup = postCall('/api/data-lakes/batches/upload-complete');
    expect(cleanup?.[1]).toEqual({ batchId: 'batch1', failedFileIds: ['id-a.txt', 'id-b.txt'] });
    // failedFiles is an $inc and failedFileNames a $set on the batch the PUT above already
    // stamped - re-sending either here would double-count the same failures.
    expect(cleanup?.[1]).not.toHaveProperty('failedFiles');
    expect(cleanup?.[1]).not.toHaveProperty('failedFileNames');

    // Order matters: once the archive has stamped filesArchivedAt, a still-live orphan is inside
    // the set the retry's restore brings back.
    const cleanupOrder = apiPost.mock.invocationCallOrder[apiPost.mock.calls.indexOf(cleanup!)];
    const archiveOrder = apiDelete.mock.invocationCallOrder[0];
    expect(cleanupOrder).toBeLessThan(archiveOrder);
  });

  it('a retry with a changed tag prefix creates a fresh lake instead of restoring the old one', async () => {
    uploadFileToUrlMock.mockRejectedValue(new Error('PUT failed'));
    seedWizard({ names: ['a.txt'] });

    const { result } = mountBatchUpload();
    act(() => result.current.mutate());
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(useDataLakeWizardStore.getState().recoverableLake).toEqual({
      id: 'lake1',
      tagPrefix: 'test:',
      slug: 'my-lake',
      organizationId: undefined,
      platformLake: false,
    });

    // The user picked a different tag prefix on Configure before retrying - nothing claims
    // it, so a fresh create is exactly as valid as a reuse would have been. The create must
    // answer with a DIFFERENT id than the archived lake's, as a real one would: reusing 'lake1'
    // here would hide whether the code distinguishes the two lakes at all.
    useDataLakeWizardStore.getState().setConfig({ tagPrefix: 'other:' });
    apiPost.mockClear();
    apiPost.mockImplementation((url: string, body?: { files?: { fileName: string }[] }) => {
      if (url === '/api/data-lakes') return Promise.resolve({ data: { id: 'lake2' } });
      if (url === '/api/data-lakes/batches') return Promise.resolve({ data: { id: 'batch2' } });
      if (url === '/api/files/generate-presigned-urls-batch') {
        const files = (body?.files ?? []).map(f => ({
          fileId: `id-${f.fileName}`,
          fileKey: `key-${f.fileName}`,
          url: `https://s3.example.com/${f.fileName}`,
          fileName: f.fileName,
        }));
        return Promise.resolve({ data: { files } });
      }
      return Promise.resolve({ data: { success: true } });
    });
    uploadFileToUrlMock.mockReset().mockResolvedValue(undefined);
    act(() => result.current.mutate());
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(postCall('/api/data-lakes')).toBeDefined();
    expect(apiPost.mock.calls.some(([url]) => url === '/api/data-lakes/lake1/lifecycle')).toBe(false);
    // The files landed in a DIFFERENT lake; lake1 is still archived and still holds 'test:'.
    // Forgetting it here is what would leave that prefix stuck for the rest of the session.
    expect(useDataLakeWizardStore.getState().recoverableLake).toEqual({
      id: 'lake1',
      tagPrefix: 'test:',
      slug: 'my-lake',
      organizationId: undefined,
      platformLake: false,
    });
  });

  /**
   * Configure stays editable behind the failure ("Back to Configuration"), so the restored lake's
   * stored settings are the first attempt's. requiredUserTag / requiredEntitlement are access
   * gates: silently keeping the originals would land the files in a lake gated more weakly than
   * the user just asked for, with nothing reported.
   */
  it('re-applies Configure edits made between attempts onto the restored lake', async () => {
    uploadFileToUrlMock.mockRejectedValue(new Error('PUT failed'));
    seedWizard({ names: ['a.txt'] });

    const { result } = mountBatchUpload();
    act(() => result.current.mutate());
    await waitFor(() => expect(result.current.isError).toBe(true));

    // Back to Configuration: add an access gate and rename, then retry on the same prefix.
    useDataLakeWizardStore.getState().setConfig({
      name: 'Renamed Lake',
      description: 'now described',
      requiredUserTag: 'LegalTeam',
    });
    apiPost.mockClear();
    apiPut.mockClear();
    uploadFileToUrlMock.mockReset().mockResolvedValue(undefined);
    act(() => result.current.mutate());
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(apiPost).toHaveBeenCalledWith('/api/data-lakes/lake1/lifecycle', { action: 'unarchive' });
    expect(putCall('/api/data-lakes/lake1')?.[1]).toEqual({
      name: 'Renamed Lake',
      description: 'now described',
      requiredUserTag: 'LegalTeam',
      // '' is the server's clear sentinel, so a gate removed between attempts is removed too.
      requiredEntitlement: '',
    });
  });

  /**
   * The unarchive landed but the settings sync didn't. Re-issuing the unarchive on the next retry
   * would hit 'Cannot restore a data lake in active status' - a 400, which is exactly what the
   * non-404 branch rethrows, so the reuse would wedge permanently on its own side effect.
   */
  it('does not re-unarchive an already-restored lake when a later step failed', async () => {
    uploadFileToUrlMock.mockRejectedValue(new Error('PUT failed'));
    seedWizard({ names: ['a.txt'] });

    const { result } = mountBatchUpload();
    act(() => result.current.mutate());
    await waitFor(() => expect(result.current.isError).toBe(true));

    // Retry 1: the unarchive succeeds, the settings sync fails.
    apiPut.mockReset().mockRejectedValue(new Error('settings write failed'));
    uploadFileToUrlMock.mockReset().mockResolvedValue(undefined);
    act(() => result.current.mutate());
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(useDataLakeWizardStore.getState().recoverableLake).toEqual({
      id: 'lake1',
      tagPrefix: 'test:',
      slug: 'my-lake',
      organizationId: undefined,
      platformLake: false,
      restored: true,
    });

    // Retry 2: the lake is already active, so this one must skip straight to the settings sync.
    apiPost.mockClear();
    apiPut.mockReset().mockResolvedValue({ data: { success: true } });
    act(() => result.current.mutate());
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(apiPost.mock.calls.some(([url]) => url === '/api/data-lakes/lake1/lifecycle')).toBe(false);
    expect(postCall('/api/data-lakes')).toBeUndefined();
    expect(putCall('/api/data-lakes/lake1')).toBeDefined();
    expect(useDataLakeWizardStore.getState().recoverableLake).toBeNull();
  });

  it('falls back to creating fresh when the archived lake was purged (404)', async () => {
    uploadFileToUrlMock.mockRejectedValue(new Error('PUT failed'));
    seedWizard({ names: ['a.txt'] });

    const { result } = mountBatchUpload();
    act(() => result.current.mutate());
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(useDataLakeWizardStore.getState().recoverableLake).toEqual({
      id: 'lake1',
      tagPrefix: 'test:',
      slug: 'my-lake',
      organizationId: undefined,
      platformLake: false,
    });

    // The remembered lake was permanently deleted from the Archived section and fully purged
    // between attempts - the server answers with a genuine 404, which is the only failure that
    // means the prefix claim is actually gone.
    apiPost.mockReset();
    apiPost.mockImplementation((url: string, body?: { files?: { fileName: string }[] }) => {
      if (url === '/api/data-lakes/lake1/lifecycle') {
        return Promise.reject({
          isAxiosError: true,
          response: { status: 404, data: { error: 'Data lake not found' } },
        });
      }
      if (url === '/api/data-lakes') return Promise.resolve({ data: { id: 'lake2' } });
      if (url === '/api/data-lakes/batches') return Promise.resolve({ data: { id: 'batch2' } });
      if (url === '/api/files/generate-presigned-urls-batch') {
        const files = (body?.files ?? []).map(f => ({
          fileId: `id-${f.fileName}`,
          fileKey: 'k',
          url: `https://s3.example.com/${f.fileName}`,
          fileName: f.fileName,
        }));
        return Promise.resolve({ data: { files } });
      }
      return Promise.resolve({ data: { success: true } });
    });
    uploadFileToUrlMock.mockReset().mockResolvedValue(undefined);
    act(() => result.current.mutate());
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(postCall('/api/data-lakes')).toBeDefined();
    const presign = postCall('/api/files/generate-presigned-urls-batch');
    expect((presign?.[1] as { dataLakeSlug: string }).dataLakeSlug).toBe('lake2');
    expect(useDataLakeWizardStore.getState().recoverableLake).toBeNull();
  });

  // The lake still exists (e.g. it moved to a status unarchive won't cross, or the call just
  // failed transiently) - findCollidingPrefixLakes has no status filter, so it still holds the
  // prefix claim. Falling back to a fresh create here would reproduce the exact collision above,
  // so this must surface the restore failure instead of masking it with a second doomed create.
  it('surfaces the restore failure (not a 404) instead of reproducing the collision', async () => {
    uploadFileToUrlMock.mockRejectedValue(new Error('PUT failed'));
    seedWizard({ names: ['a.txt'] });

    const { result } = mountBatchUpload();
    act(() => result.current.mutate());
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(useDataLakeWizardStore.getState().recoverableLake).toEqual({
      id: 'lake1',
      tagPrefix: 'test:',
      slug: 'my-lake',
      organizationId: undefined,
      platformLake: false,
    });

    apiPost.mockReset();
    apiPost.mockImplementation((url: string) => {
      if (url === '/api/data-lakes/lake1/lifecycle') {
        return Promise.reject({
          isAxiosError: true,
          response: { status: 400, data: { error: "Cannot restore a data lake in 'deleted' status" } },
        });
      }
      return Promise.resolve({ data: { success: true } });
    });
    act(() => result.current.mutate());
    await waitFor(() => expect(result.current.isError).toBe(true));

    // No second create attempt - the restore failure propagated instead of being masked.
    expect(postCall('/api/data-lakes')).toBeUndefined();
    expect(useDataLakeWizardStore.getState().uploadProgress.errorMessage).toBe(
      "Cannot restore a data lake in 'deleted' status"
    );
    // Still remembered - a later retry (once the transient/status issue clears) can try again.
    expect(useDataLakeWizardStore.getState().recoverableLake).toEqual({
      id: 'lake1',
      tagPrefix: 'test:',
      slug: 'my-lake',
      organizationId: undefined,
      platformLake: false,
    });
  });
});

/**
 * The fileless commit (#1916): a lake whose only source is a Google Drive folder. Before this the
 * wizard could not produce one at all - the commit path was an upload pipeline that threw on an
 * empty file set - so these cover the create + connect ordering and, above all, that a commit which
 * cannot be completed leaves nothing behind.
 */
describe('useCreateLakeFromDrive (#1916)', () => {
  const seedDriveOnly = (folder: { driveFolderId: string; folderName?: string } = { driveFolderId: 'FOLDER1' }) =>
    useDataLakeWizardStore.setState({
      targetLake: null,
      allFiles: [],
      pendingDriveFolder: folder,
      config: {
        name: 'Drive Only Lake',
        description: '',
        tagPrefix: 'drive:',
        requiredUserTag: '',
        requiredEntitlement: '',
        conflictResolution: 'skip',
      },
    });

  const mountDriveCommit = () => mountHook(useCreateLakeFromDrive);

  beforeEach(() => {
    apiPost.mockReset();
    apiPut.mockReset().mockResolvedValue({ data: { success: true } });
    apiDelete.mockReset().mockResolvedValue({ data: { success: true } });
    // This suite asserts uploadFileToUrlMock is never called (the fileless commit has no upload
    // step) - reset its call history too, not just the other mocks, so a call left over from
    // whichever describe block ran immediately before this one can't produce a false positive.
    uploadFileToUrlMock.mockClear();
    toastMock.error.mockClear();
    toastMock.success.mockClear();
    installApiPostRouter();
    useDataLakeWizardStore.getState().resetWizard();
  });

  it('creates the lake and binds the folder, with no batch or upload in between', async () => {
    seedDriveOnly({ driveFolderId: 'FOLDER1', folderName: 'Contracts' });

    const { result } = mountDriveCommit();
    act(() => result.current.mutate());
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(postCall('/api/data-lakes')?.[1]).toMatchObject({ name: 'Drive Only Lake', fileTagPrefix: 'drive:' });
    expect(postCall('/api/data-lakes/drive-sync')?.[1]).toEqual({
      dataLakeId: 'lake1',
      driveFolderId: 'FOLDER1',
      folderName: 'Contracts',
    });
    // No files, so nothing that belongs to the upload pipeline should have run.
    expect(postCall('/api/data-lakes/batches')).toBeUndefined();
    expect(uploadFileToUrlMock).not.toHaveBeenCalled();
  });

  // #3222: the fileless path has its own commit and its own Complete screen, so it needs its own
  // wire - the batch path's assignment never runs here.
  it('records the created lake status on the fileless path too', async () => {
    apiPost.mockImplementation((url: string) => {
      if (url === '/api/data-lakes') return Promise.resolve({ data: { id: 'lake1', status: 'draft' } });
      return Promise.resolve({ data: { success: true } });
    });
    seedDriveOnly();

    const { result } = mountDriveCommit();
    act(() => result.current.mutate());
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(useDataLakeWizardStore.getState().uploadProgress.lakeStatus).toBe('draft');
  });

  it('moves a plan refusal at create time to the final error state', async () => {
    apiPost.mockRejectedValue({
      isAxiosError: true,
      message: 'Request failed with status code 403',
      response: {
        status: 403,
        data: { error: 'Data lakes need a paid plan.', code: 'DATA_LAKE_PLAN_REQUIRED' },
      },
    });
    seedDriveOnly();
    useDataLakeWizardStore.getState().setStep('config');

    const { result } = mountDriveCommit();
    act(() => result.current.mutate());
    await waitFor(() => expect(result.current.isError).toBe(true));

    const { step, uploadProgress } = useDataLakeWizardStore.getState();
    expect(step).toBe('upload');
    expect(uploadProgress).toMatchObject({
      status: 'error',
      errorKind: 'entitlement',
      errorMessage: 'Data lakes need a paid plan.',
    });
    expect(postCall('/api/data-lakes/drive-sync')).toBeUndefined();
  });

  it('lands the wizard on the upload step with a fileless progress record', async () => {
    seedDriveOnly();

    const { result } = mountDriveCommit();
    act(() => result.current.mutate());
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    const { step, uploadProgress } = useDataLakeWizardStore.getState();
    expect(step).toBe('upload');
    expect(uploadProgress.status).toBe('complete');
    // UploadStep tells the Drive commit apart by this zero, so it must stay zero.
    expect(uploadProgress.totalFiles).toBe(0);
  });

  it('rolls the lake it just created back when the connect is refused, leaving no visible orphan', async () => {
    // The acceptance criterion the whole deferral exists for: an attempt that cannot finish must
    // leave the user with neither a lake nor a connection row. The route archives rather than hard
    // deletes, which is what keeps it out of every list (verified live on local self-host).
    apiPost.mockImplementation((url: string) => {
      if (url === '/api/data-lakes') return Promise.resolve({ data: { id: 'lake1' } });
      if (url === '/api/data-lakes/drive-sync') {
        return Promise.reject(
          Object.assign(new Error('Request failed'), {
            isAxiosError: true,
            response: { status: 403, data: { error: 'You do not have permission to read that Google Drive folder.' } },
          })
        );
      }
      return Promise.resolve({ data: { success: true } });
    });
    seedDriveOnly();

    const { result } = mountDriveCommit();
    act(() => result.current.mutate());
    await waitFor(() => expect(result.current.isError).toBe(true));

    expect(deleteCalledWith('/api/data-lakes/lake1')).toBe(true);
    expect(toastMock.success).not.toHaveBeenCalled();
    // The server's specific refusal reaches the user, not a generic string.
    expect(useDataLakeWizardStore.getState().uploadProgress.errorMessage).toBe(
      'You do not have permission to read that Google Drive folder.'
    );
    // Archive succeeded, so the Failed screen is cleared to say the lake is gone.
    expect(useDataLakeWizardStore.getState().uploadProgress.driveRollback).toBe('archived');
    // Archived with its prefix claim intact, so a same-prefix retry has to restore it - the
    // Drive-only path hits #3231 exactly like the upload path does without this.
    expect(useDataLakeWizardStore.getState().recoverableLake).toEqual({
      id: 'lake1',
      tagPrefix: 'drive:',
      organizationId: undefined,
    });
  });

  /**
   * The fileless commit archives its own lake on a refused connect, so it holds a prefix claim
   * the same way a failed upload does. Before this it called createWizardLake unconditionally,
   * so the second attempt collided on that claim and the user was stuck with no visible lake -
   * #3231 in the Drive path.
   */
  it('a same-prefix retry after a refused connect restores the archived lake instead of colliding', async () => {
    let connectAttempts = 0;
    apiPost.mockImplementation((url: string) => {
      if (url === '/api/data-lakes') return Promise.resolve({ data: { id: 'lake1' } });
      if (url === '/api/data-lakes/drive-sync') {
        connectAttempts++;
        // Refuse the first connect, accept the retry.
        if (connectAttempts === 1) {
          return Promise.reject(
            Object.assign(new Error('Request failed'), {
              isAxiosError: true,
              response: { status: 409, data: { error: 'This Drive folder is already connected to another data lake' } },
            })
          );
        }
        return Promise.resolve({ data: { success: true } });
      }
      return Promise.resolve({ data: { success: true } });
    });
    seedDriveOnly();

    const { result } = mountDriveCommit();
    act(() => result.current.mutate());
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(useDataLakeWizardStore.getState().recoverableLake).toEqual({
      id: 'lake1',
      tagPrefix: 'drive:',
      organizationId: undefined,
    });

    apiPost.mockClear();
    act(() => result.current.mutate());
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    // No second create - the archived lake was restored and reused.
    expect(postCall('/api/data-lakes')).toBeUndefined();
    expect(apiPost).toHaveBeenCalledWith('/api/data-lakes/lake1/lifecycle', { action: 'unarchive' });
    expect(postCall('/api/data-lakes/drive-sync')?.[1]).toMatchObject({ dataLakeId: 'lake1' });
    // The commit landed in that lake, so it stops being a reuse candidate.
    expect(useDataLakeWizardStore.getState().recoverableLake).toBeNull();
  });

  it('applies Configure edits made before a Drive retry onto the restored lake', async () => {
    let connectAttempts = 0;
    apiPost.mockImplementation((url: string) => {
      if (url === '/api/data-lakes') return Promise.resolve({ data: { id: 'lake1' } });
      if (url === '/api/data-lakes/drive-sync') {
        connectAttempts++;
        if (connectAttempts === 1) {
          return Promise.reject(
            Object.assign(new Error('Request failed'), {
              isAxiosError: true,
              response: { status: 403, data: { error: 'Not a manager of that folder' } },
            })
          );
        }
        return Promise.resolve({ data: { success: true } });
      }
      return Promise.resolve({ data: { success: true } });
    });
    seedDriveOnly();

    const { result } = mountDriveCommit();
    act(() => result.current.mutate());
    await waitFor(() => expect(result.current.isError).toBe(true));

    useDataLakeWizardStore.getState().setConfig({ requiredUserTag: 'LegalTeam' });
    apiPut.mockClear();
    act(() => result.current.mutate());
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(putCall('/api/data-lakes/lake1')?.[1]).toMatchObject({ requiredUserTag: 'LegalTeam' });
  });

  it('still reports the refusal when the rollback archive also fails', async () => {
    // Cleanup is best-effort; it must never mask the error the user needs to read.
    apiPost.mockImplementation((url: string) => {
      if (url === '/api/data-lakes') return Promise.resolve({ data: { id: 'lake1' } });
      if (url === '/api/data-lakes/drive-sync') {
        return Promise.reject(
          Object.assign(new Error('Request failed'), {
            isAxiosError: true,
            response: { status: 409, data: { error: 'This Drive folder is already connected to another data lake' } },
          })
        );
      }
      return Promise.resolve({ data: { success: true } });
    });
    apiDelete.mockRejectedValue(new Error('delete failed'));
    seedDriveOnly();

    const { result } = mountDriveCommit();
    act(() => result.current.mutate());
    await waitFor(() => expect(result.current.isError).toBe(true));

    expect(useDataLakeWizardStore.getState().uploadProgress.errorMessage).toBe(
      'This Drive folder is already connected to another data lake'
    );
    // ...and the screen must not claim a rollback that did not happen: the lake is still live.
    expect(useDataLakeWizardStore.getState().uploadProgress.driveRollback).toBe('failed');
  });

  it('creates nothing at all when the lake create itself is refused', async () => {
    apiPost.mockImplementation((url: string) => {
      if (url === '/api/data-lakes') {
        return Promise.reject(
          Object.assign(new Error('Request failed'), { isAxiosError: true, response: { status: 422, data: {} } })
        );
      }
      return Promise.resolve({ data: { success: true } });
    });
    seedDriveOnly();

    const { result } = mountDriveCommit();
    act(() => result.current.mutate());
    await waitFor(() => expect(result.current.isError).toBe(true));

    expect(postCall('/api/data-lakes/drive-sync')).toBeUndefined();
    expect(apiDelete).not.toHaveBeenCalled();
    // No rollback was attempted because no lake exists - the screen claims nothing either way.
    expect(useDataLakeWizardStore.getState().uploadProgress.driveRollback).toBeUndefined();
  });

  it('fails fast without ever calling the API when offline', async () => {
    const onLineSpy = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    seedDriveOnly();

    const { result } = mountDriveCommit();
    act(() => result.current.mutate());
    await waitFor(() => expect(result.current.isError).toBe(true));

    expect(apiPost).not.toHaveBeenCalled();
    expect(useDataLakeWizardStore.getState().uploadProgress.errorKind).toBe('network');
    onLineSpy.mockRestore();
  });

  it('refuses to run with no folder picked, before creating a lake it could not connect', async () => {
    useDataLakeWizardStore.setState({ targetLake: null, allFiles: [], pendingDriveFolder: null });

    const { result } = mountDriveCommit();
    act(() => result.current.mutate());
    await waitFor(() => expect(result.current.isError).toBe(true));

    expect(apiPost).not.toHaveBeenCalled();
  });
});

/**
 * The source card picked on the first screen IS the lake's `origin` declaration (#3817). It used to
 * be inferred from a parked Drive folder, which made a Drive lake created before the folder was
 * picked curated - and a curated lake is refused by the very bind door that lake exists for
 * (acceptsConnectorContent).
 */
describe('createWizardLake - origin declared by the chosen source', () => {
  beforeEach(() => {
    apiPost.mockReset();
    apiPut.mockReset().mockResolvedValue({ data: { success: true } });
    apiDelete.mockReset().mockResolvedValue({ data: { success: true } });
    uploadFileToUrlMock.mockReset().mockResolvedValue(undefined);
    toastMock.error.mockClear();
    toastMock.success.mockClear();
    toastMock.warning.mockClear();
    installApiPostRouter();
    useDataLakeWizardStore.getState().resetWizard();
  });

  const createdLakeBody = () => postCall('/api/data-lakes')?.[1] as Record<string, unknown>;

  const runCreate = async () => {
    const { result } = mountBatchUpload();
    act(() => result.current.mutate());
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
  };

  it('declares an upload lake curated', async () => {
    seedWizard({ names: ['a.txt'] });
    useDataLakeWizardStore.setState({ createSource: 'upload' });

    await runCreate();

    expect(createdLakeBody()).toMatchObject({ origin: 'curated' });
  });

  it('declares a Drive lake connector-fed even before a folder is picked', async () => {
    seedWizard({ names: ['a.txt'] });
    useDataLakeWizardStore.setState({ createSource: 'googleDrive', pendingDriveFolder: null });

    await runCreate();

    expect(createdLakeBody()).toMatchObject({ origin: 'connector-fed' });
  });

  it('still declares connector-fed on the fileless Drive commit', async () => {
    seedWizard({ names: [] });
    useDataLakeWizardStore.setState({
      createSource: 'googleDrive',
      allFiles: [],
      pendingDriveFolder: { driveFolderId: 'FOLDER1', folderName: 'Contracts' },
    });

    const { result } = mountHook(useCreateLakeFromDrive);
    act(() => result.current.mutate());
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(createdLakeBody()).toMatchObject({ origin: 'connector-fed' });
  });

  it('sends no origin in append mode, where the existing lake already declares its own', async () => {
    seedWizard({ names: ['a.txt'], targetLake: { id: 'existing', slug: 'existing' } });

    await runCreate();

    // Append creates no lake at all, so there is nothing to declare.
    expect(postCall('/api/data-lakes')).toBeUndefined();
  });
});

/**
 * Files AND a Drive folder picked in the same create: the batch owns the lake's creation, and the
 * Drive folder is bound afterwards - late enough that the total-failure rollback can't strand it.
 */
describe('useBatchUpload with a pending Drive folder (#1916)', () => {
  beforeEach(() => {
    apiPost.mockReset();
    apiPut.mockReset().mockResolvedValue({ data: { success: true } });
    apiDelete.mockReset().mockResolvedValue({ data: { success: true } });
    uploadFileToUrlMock.mockReset().mockResolvedValue(undefined);
    toastMock.error.mockClear();
    toastMock.success.mockClear();
    installApiPostRouter();
    useDataLakeWizardStore.getState().resetWizard();
  });

  it('connects the folder to the lake the batch created', async () => {
    seedWizard({ names: ['a.txt'] });
    useDataLakeWizardStore.setState({ pendingDriveFolder: { driveFolderId: 'FOLDER1', folderName: 'Contracts' } });

    const { result } = mountBatchUpload();
    act(() => result.current.mutate());
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(postCall('/api/data-lakes/drive-sync')?.[1]).toMatchObject({ dataLakeId: 'lake1' });
  });

  it('does not connect when every upload failed, since that rolls the lake back', async () => {
    // Connecting before the outcome was known would leave a connection row pointing at a deleted
    // lake - the stranding #1807 describes.
    uploadFileToUrlMock.mockRejectedValue(new Error('PUT failed'));
    seedWizard({ names: ['a.txt'] });
    useDataLakeWizardStore.setState({ pendingDriveFolder: { driveFolderId: 'FOLDER1' } });

    const { result } = mountBatchUpload();
    act(() => result.current.mutate());
    await waitFor(() => expect(result.current.isError).toBe(true));

    expect(postCall('/api/data-lakes/drive-sync')).toBeUndefined();
    expect(deleteCalledWith('/api/data-lakes/lake1')).toBe(true);
  });

  it('keeps the batch a success when only the Drive connect fails, and says which half failed', async () => {
    apiPost.mockImplementation((url: string, body?: { files?: { fileName: string }[] }) => {
      if (url === '/api/data-lakes/drive-sync') {
        return Promise.reject(
          Object.assign(new Error('Request failed'), {
            isAxiosError: true,
            response: { status: 403, data: { error: 'You do not have permission to read that Google Drive folder.' } },
          })
        );
      }
      if (url === '/api/data-lakes') return Promise.resolve({ data: { id: 'lake1' } });
      if (url === '/api/data-lakes/batches') return Promise.resolve({ data: { id: 'batch1' } });
      if (url === '/api/files/generate-presigned-urls-batch') {
        const files = (body?.files ?? []).map(f => ({
          fileId: `id-${f.fileName}`,
          fileKey: `key-${f.fileName}`,
          url: `https://s3.example.com/${f.fileName}`,
          fileName: f.fileName,
        }));
        return Promise.resolve({ data: { files } });
      }
      return Promise.resolve({ data: { success: true } });
    });
    seedWizard({ names: ['a.txt'] });
    useDataLakeWizardStore.setState({ pendingDriveFolder: { driveFolderId: 'FOLDER1' } });

    const { result } = mountBatchUpload();
    act(() => result.current.mutate());
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    // The files landed, so the lake stays and the batch is a success...
    expect(deleteCalledWith('/api/data-lakes/lake1')).toBe(false);
    expect(useDataLakeWizardStore.getState().uploadProgress.status).toBe('complete');
    // ...but the user is told the Drive half did not, why, and where to retry - this mutation
    // offers no retry of its own once the files have landed.
    expect(toastMock.error).toHaveBeenCalledWith(
      expect.stringContaining('You do not have permission to read that Google Drive folder.'),
      expect.anything()
    );
    expect(toastMock.error.mock.calls[0]?.[0]).toContain("connect it from the data lake's header");
  });

  it('never connects in append mode, where the lake already has its own Drive control', async () => {
    seedWizard({ names: ['a.txt'], targetLake: { id: 'existing', slug: 'existing-slug' } });
    useDataLakeWizardStore.setState({ pendingDriveFolder: { driveFolderId: 'FOLDER1' } });

    const { result } = mountBatchUpload();
    act(() => result.current.mutate());
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(postCall('/api/data-lakes/drive-sync')).toBeUndefined();
  });
});

describe('useBatchProgressListener - processingFailedFiles (#1412)', () => {
  beforeEach(() => {
    subscribeToAction.mockClear();
    useDataLakeWizardStore.setState({
      uploadProgress: {
        totalFiles: 1,
        uploadedFiles: 1,
        chunkedFiles: 0,
        vectorizedFiles: 0,
        failedFiles: 0,
        failedFileNames: [],
        processingFailedFiles: 0,
        status: 'uploading',
        currentBatchId: 'batch1',
      },
    });
  });

  it('applies processingFailedFiles from a data_lake_batch_progress message for the active batch', () => {
    mountHook(useBatchProgressListener);
    const [, onMessage] = subscribeToAction.mock.calls.at(-1)!;

    act(() => {
      onMessage({
        action: 'data_lake_batch_progress',
        batchId: 'batch1',
        failedFiles: 1,
        processingFailedFiles: 1,
      });
    });

    expect(useDataLakeWizardStore.getState().uploadProgress.processingFailedFiles).toBe(1);
    expect(useDataLakeWizardStore.getState().uploadProgress.failedFiles).toBe(1);
  });

  it('ignores a message for a different batch', () => {
    mountHook(useBatchProgressListener);
    const [, onMessage] = subscribeToAction.mock.calls.at(-1)!;

    act(() => {
      onMessage({
        action: 'data_lake_batch_progress',
        batchId: 'someone-elses-batch',
        processingFailedFiles: 5,
      });
    });

    expect(useDataLakeWizardStore.getState().uploadProgress.processingFailedFiles).toBe(0);
  });
});

/**
 * `fileCount` is a cached rollup on the lake DOCUMENT. The server recomputes it in
 * `finalizeBatchIfComplete` BEFORE emitting the completion message, so by the time this listener
 * fires the DB is already correct and only the client cache is stale. The upload doors invalidate
 * the lake list at SUBMIT time - too early, since ingestion has not run - so completion is the only
 * moment that can refresh it. Without this the count sits stale until a hard refresh.
 */
describe('useBatchProgressListener - progress status only, no cache invalidation (#3234 follow-up)', () => {
  const seedActiveBatch = () =>
    useDataLakeWizardStore.setState({
      uploadProgress: {
        totalFiles: 1,
        uploadedFiles: 1,
        chunkedFiles: 0,
        vectorizedFiles: 0,
        failedFiles: 0,
        failedFileNames: [],
        processingFailedFiles: 0,
        status: 'uploading',
        currentBatchId: 'batch1',
      },
    });

  // Spy on the prototype rather than reshaping mountHook, which owns its QueryClient internally.
  // Restored in afterEach, NOT at the end of each test body: this file sets no `restoreMocks` in
  // its vitest config, so a thrown assertion would otherwise leave invalidateQueries mocked for
  // every test that runs after it.
  let spy: ReturnType<typeof vi.spyOn>;

  const invalidatedKeys = () =>
    spy.mock.calls.map(([arg]) => JSON.stringify((arg as { queryKey?: unknown })?.queryKey));

  beforeEach(() => {
    subscribeToAction.mockClear();
    seedActiveBatch();
    spy = vi.spyOn(QueryClient.prototype, 'invalidateQueries').mockResolvedValue(undefined);
  });

  afterEach(() => {
    spy.mockRestore();
  });

  it.each(['completed', 'completed_with_errors'] as const)(
    // This listener unsubscribes as soon as Done (resetWizard) clears currentBatchId - which
    // happens the moment browser uploads finish, before a still-ingesting batch's completed
    // message can arrive - so it must not own cache invalidation. That moved to
    // useDataLakeBatchCompletionSync below, which stays subscribed independent of this store field.
    'updates progress status to complete on %s, but invalidates nothing',
    status => {
      mountHook(useBatchProgressListener);
      const [, onMessage] = subscribeToAction.mock.calls.at(-1)!;

      act(() => {
        onMessage({ action: 'data_lake_batch_progress', batchId: 'batch1', status });
      });

      expect(useDataLakeWizardStore.getState().uploadProgress.status).toBe('complete');
      expect(invalidatedKeys()).toEqual([]);
    }
  );

  it('does not invalidate on an ordinary progress tick either', () => {
    mountHook(useBatchProgressListener);
    const [, onMessage] = subscribeToAction.mock.calls.at(-1)!;

    act(() => {
      onMessage({ action: 'data_lake_batch_progress', batchId: 'batch1', chunkedFiles: 1 });
    });

    expect(invalidatedKeys()).toEqual([]);
  });
});

describe('useDataLakeBatchCompletionSync - keeps lake/health/tag-counts/article/file caches in sync with ANY batch completion', () => {
  let spy: ReturnType<typeof vi.spyOn>;

  const invalidatedKeys = () =>
    spy.mock.calls.map(([arg]) => JSON.stringify((arg as { queryKey?: unknown })?.queryKey));

  beforeEach(() => {
    subscribeToAction.mockClear();
    spy = vi.spyOn(QueryClient.prototype, 'invalidateQueries').mockResolvedValue(undefined);
  });

  afterEach(() => {
    spy.mockRestore();
  });

  it.each(['completed', 'completed_with_errors'] as const)(
    'invalidates the lake list, health, tag-counts, articles, and files roots on %s',
    status => {
      mountHook(useDataLakeBatchCompletionSync);
      const [, onMessage] = subscribeToAction.mock.calls.at(-1)!;

      act(() => {
        onMessage({ action: 'data_lake_batch_progress', batchId: 'batch1', status });
      });

      // Literal key values, not just names, so a rename of a key's VALUE still fails here rather
      // than silently agreeing with itself.
      expect(invalidatedKeys()).toEqual(
        expect.arrayContaining([
          JSON.stringify(['data-lakes']),
          JSON.stringify(['dataLakeHealth']),
          JSON.stringify(['dataLakeTagCounts']),
          // #3238 review (onoya): an already-open category/Uncategorized view queries these
          // independently of the tag-count tree, and was staying stale without this.
          JSON.stringify(['dataLakeArticles']),
          JSON.stringify(['dataLakeFiles']),
        ])
      );
    }
  );

  it('does not invalidate on an ordinary progress tick', () => {
    // The guard against "just invalidate on every message": mid-ingest the server rollup has not
    // run yet, so refetching then would re-cache the stale count and cost a request per tick.
    mountHook(useDataLakeBatchCompletionSync);
    const [, onMessage] = subscribeToAction.mock.calls.at(-1)!;

    act(() => {
      onMessage({ action: 'data_lake_batch_progress', batchId: 'batch1', chunkedFiles: 1 });
    });

    expect(invalidatedKeys()).toEqual([]);
  });

  it('invalidates even with no active batch in the wizard store - the Done/resetWizard regression (#3234)', () => {
    // Mirrors what actually happens: Done clears currentBatchId to undefined synchronously, before
    // browser uploads have even finished chunking/vectorizing server-side.
    useDataLakeWizardStore.setState({
      uploadProgress: {
        totalFiles: 0,
        uploadedFiles: 0,
        chunkedFiles: 0,
        vectorizedFiles: 0,
        failedFiles: 0,
        failedFileNames: [],
        processingFailedFiles: 0,
        status: 'idle',
        currentBatchId: undefined,
      },
    });

    mountHook(useDataLakeBatchCompletionSync);
    const [, onMessage] = subscribeToAction.mock.calls.at(-1)!;

    act(() => {
      onMessage({
        action: 'data_lake_batch_progress',
        batchId: 'batch-still-ingesting-in-background',
        status: 'completed',
      });
    });

    expect(invalidatedKeys()).toContain(JSON.stringify(['dataLakeTagCounts']));
  });
});

describe('upload readiness analytics survives the wizard session', () => {
  beforeEach(() => {
    apiPost.mockReset();
    uploadFileToUrlMock.mockReset();
    uploadFileToUrlMock.mockResolvedValue(undefined);
    subscribeToAction.mockClear();
    logEvent.mockClear();
    useDataLakeWizardStore.getState().resetWizard();
    installApiPostRouter();
    seedWizardFile();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    useDataLakeWizardStore.getState().resetWizard();
  });

  const mountUploadAndCompletion = () =>
    mountHook(() => {
      useDataLakeBatchCompletionSync();
      return useBatchUpload();
    });

  const complete = (batchId = 'batch1', files = 1) => {
    const [, onMessage] = subscribeToAction.mock.calls.at(-1)!;
    return onMessage({
      action: 'data_lake_batch_progress',
      batchId,
      status: 'completed',
      chunkedFiles: files,
      vectorizedFiles: files,
    });
  };

  it.each(['resetWizard', 'closeWizard'] as const)('logs once after %s before ingestion completes', async action => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const { result } = mountUploadAndCompletion();
    await act(async () => {
      await result.current.mutateAsync();
    });
    act(() => {
      useDataLakeWizardStore.getState()[action]();
    });
    now.mockReturnValue(1_500);
    await act(async () => {
      await complete();
      await complete();
    });
    expect(logEvent).toHaveBeenCalledExactlyOnceWith({
      type: 'file_ready_ms',
      metadata: { milliseconds: 500, files: 1 },
    });
  });

  it('buffers terminal readiness until every browser upload settles', async () => {
    seedWizard({ names: ['a.txt', 'b.txt'] });
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const { result } = mountUploadAndCompletion();
    uploadFileToUrlMock.mockImplementation(async () => {
      now.mockReturnValue(1_300);
      await complete('batch1', 1);
      expect(logEvent).not.toHaveBeenCalled();
    });
    await act(async () => {
      await result.current.mutateAsync();
    });
    expect(logEvent).toHaveBeenCalledExactlyOnceWith({
      type: 'file_ready_ms',
      metadata: { milliseconds: 300, files: 2 },
    });
  });

  it('retains an early completion until the upload result supplies the final file count', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const { result } = mountUploadAndCompletion();
    uploadFileToUrlMock.mockImplementation(async () => {
      now.mockReturnValue(1_400);
      await complete();
      now.mockReturnValue(1_450);
      const [, onMessage] = subscribeToAction.mock.calls.at(-1)!;
      await onMessage({ action: 'data_lake_batch_progress', batchId: 'batch1', chunkedFiles: 1 });
      expect(logEvent).not.toHaveBeenCalled();
    });
    await act(async () => {
      await result.current.mutateAsync();
    });
    expect(logEvent).toHaveBeenCalledExactlyOnceWith({
      type: 'file_ready_ms',
      metadata: { milliseconds: 400, files: 1 },
    });
  });

  it('logs readiness when the terminal batch skipped a file', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const { result } = mountUploadAndCompletion();
    await act(async () => {
      await result.current.mutateAsync();
    });
    now.mockReturnValue(1_500);
    const [, onMessage] = subscribeToAction.mock.calls.at(-1)!;
    await act(async () => {
      await onMessage({
        action: 'data_lake_batch_progress',
        batchId: 'batch1',
        status: 'completed',
        skippedFiles: 1,
      });
    });
    expect(logEvent).toHaveBeenCalledExactlyOnceWith({
      type: 'file_ready_ms',
      metadata: { milliseconds: 500, files: 1 },
    });
  });

  it('logs readiness when processing completes with an error', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const { result } = mountUploadAndCompletion();
    await act(async () => {
      await result.current.mutateAsync();
    });
    now.mockReturnValue(1_500);
    const [, onMessage] = subscribeToAction.mock.calls.at(-1)!;
    await act(async () => {
      await onMessage({
        action: 'data_lake_batch_progress',
        batchId: 'batch1',
        status: 'completed_with_errors',
        failedFiles: 1,
        processingFailedFiles: 1,
      });
    });
    expect(logEvent).toHaveBeenCalledExactlyOnceWith({
      type: 'file_ready_ms',
      metadata: { milliseconds: 500, files: 1 },
    });
  });

  it('keeps separate timings for two wizard sessions finishing out of order', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const { result } = mountUploadAndCompletion();
    await act(async () => {
      await result.current.mutateAsync();
    });
    act(() => {
      useDataLakeWizardStore.getState().resetWizard();
    });
    installApiPostRouter();
    apiPost
      .mockImplementationOnce(() => Promise.resolve({ data: { id: 'lake2', slug: 'second' } }))
      .mockImplementationOnce(() => Promise.resolve({ data: { id: 'batch2' } }));
    seedWizardFile();
    now.mockReturnValue(1_200);
    await act(async () => {
      await result.current.mutateAsync();
    });
    act(() => {
      useDataLakeWizardStore.getState().resetWizard();
    });
    now.mockReturnValue(1_500);
    await act(async () => {
      await complete('batch2');
    });
    now.mockReturnValue(1_800);
    await act(async () => {
      await complete('batch1');
    });
    expect(logEvent.mock.calls).toEqual([
      [{ type: 'file_ready_ms', metadata: { milliseconds: 300, files: 1 } }],
      [{ type: 'file_ready_ms', metadata: { milliseconds: 800, files: 1 } }],
    ]);
  });

  it('does not emit readiness for another browser session or a failed ingestion', async () => {
    const { result } = mountUploadAndCompletion();
    await act(async () => {
      await result.current.mutateAsync();
    });
    const [, onMessage] = subscribeToAction.mock.calls.at(-1)!;
    await act(async () => {
      await complete('untracked-batch');
      await onMessage({ action: 'data_lake_batch_progress', batchId: 'batch1', status: 'failed' });
      await complete();
    });
    expect(logEvent).not.toHaveBeenCalled();
  });
});
