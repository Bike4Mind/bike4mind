import { describe, it, expect, vi, beforeEach } from 'vitest';

const { apiPost, apiPut, apiDelete } = vi.hoisted(() => ({
  apiPost: vi.fn(),
  apiPut: vi.fn(() => Promise.resolve({ data: {} })),
  apiDelete: vi.fn(() => Promise.resolve({ data: {} })),
}));

vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() } }));
vi.mock('@client/app/contexts/ApiContext', () => ({
  api: { post: apiPost, put: apiPut, delete: apiDelete },
}));
vi.mock('@client/app/utils/uploadFileToUrl', () => ({ uploadFileToUrl: vi.fn(() => Promise.resolve()) }));
vi.mock('@client/app/hooks/data/dataLakes', () => ({ activeOrgId: () => undefined }));

import { createWizardLake, runBatchUpload, type BatchUploadInputs } from './dataLakeUploadPipeline';
import { useDataLakeWizardStore } from '@client/app/stores/useDataLakeWizardStore';

const config: BatchUploadInputs['config'] = {
  name: 'Param Lake',
  description: '',
  tagPrefix: 'param:',
  requiredUserTag: '',
  requiredEntitlement: '',
  conflictResolution: 'skip',
};

const file = {
  file: new File(['contents'], 'a.txt', { type: 'text/plain' }),
  relativePath: 'a.txt',
  size: 8,
  type: 'text/plain',
  excluded: false,
  isDuplicate: false,
};

const postCall = (url: string) => apiPost.mock.calls.find(([u]) => u === url);

describe('lake upload pipeline takes its inputs as parameters', () => {
  beforeEach(() => {
    apiPost.mockReset().mockImplementation((url: string, body?: { files?: { fileName: string }[] }) => {
      if (url === '/api/data-lakes') return Promise.resolve({ data: { id: 'lake1', slug: 'param-lake' } });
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
    useDataLakeWizardStore.getState().resetWizard();
    useDataLakeWizardStore.setState({ createSource: 'upload', allFiles: [] });
  });

  it('createWizardLake builds the request from its arguments, not the wizard store', async () => {
    const created = await createWizardLake(config, 'param:', 'googleDrive');

    expect(created).toMatchObject({ id: 'lake1', slug: 'param-lake' });
    expect(postCall('/api/data-lakes')?.[1]).toMatchObject({
      name: 'Param Lake',
      fileTagPrefix: 'param:',
      origin: 'connector-fed',
    });
  });

  it('createWizardLake omits origin when no source is given', async () => {
    await createWizardLake(config, 'param:', null);

    expect(postCall('/api/data-lakes')?.[1]).not.toHaveProperty('origin');
  });

  it('createWizardLake sends ownerKind only when the platform option is on', async () => {
    await createWizardLake({ ...config, platformLake: true }, 'param:', null);
    expect(postCall('/api/data-lakes')?.[1]).toMatchObject({ ownerKind: 'platform' });

    apiPost.mockClear();
    await createWizardLake({ ...config, platformLake: false }, 'param:', null);
    expect(postCall('/api/data-lakes')?.[1]).not.toHaveProperty('ownerKind');
  });

  it('runBatchUpload creates the lake and uploads the files it was handed with an empty wizard store', async () => {
    const result = await runBatchUpload(
      {
        config,
        allFiles: [file],
        targetLake: null,
        optionalSteps: useDataLakeWizardStore.getState().optionalSteps,
        pendingDriveFolder: null,
        recoverableLake: null,
        createSource: 'googleDrive',
      },
      {
        updateUploadProgress: vi.fn(),
        setStep: vi.fn(),
        setRecoverableLake: vi.fn(),
        onBatchCreated: vi.fn(),
        onUploadComplete: vi.fn(),
        refreshUser: () => Promise.resolve(),
      }
    );

    expect(result).toMatchObject({ dataLakeId: 'lake1', batchId: 'batch1', uploadedCount: 1, failedCount: 0 });
    expect(postCall('/api/data-lakes')?.[1]).toMatchObject({ origin: 'connector-fed' });
  });
});
