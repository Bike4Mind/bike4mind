import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IpcMain } from 'electron';
import { IPC_CHANNELS } from '@shared/ipc';
import { StudioCompositionCreateInputSchema, defaultStudioTimeline } from '@bike4mind/common';
import type { AuthService } from '../../auth/AuthService';
import type { SessionStore } from '../SessionStore';
import type { MediaStore } from '../media/MediaStore';
import { registerProductions } from './registerProductions';
import { ProductionsService } from './ProductionsService';
import { pickAndUploadImage } from '../media/uploadPickedImage';

vi.mock('../media/uploadPickedImage', () => ({ pickAndUploadImage: vi.fn() }));
vi.mock('./projectCapture', () => ({ captureProjectPage: vi.fn() }));
vi.mock('electron', () => ({ dialog: { showOpenDialog: vi.fn() } }));

const ID = 'c'.repeat(24);
const TIMELINE = defaultStudioTimeline('ad_campaign');
const VARIATION_BODY = StudioCompositionCreateInputSchema.parse({ title: 'Copy', template: 'blank' });

afterEach(() => vi.restoreAllMocks());

function setup() {
  const handlers = new Map<string, (event: unknown, raw: unknown) => unknown>();
  const ipc = {
    handle: (channel: string, listener: (event: unknown, raw: unknown) => unknown) => handlers.set(channel, listener),
  };
  const spies = {
    list: vi
      .spyOn(ProductionsService.prototype, 'list')
      .mockResolvedValue({ ok: true, value: { items: [], nextSkip: null } }),
    get: vi
      .spyOn(ProductionsService.prototype, 'get')
      .mockResolvedValue({ ok: false, error: { kind: 'not-found', message: '' } }),
    create: vi
      .spyOn(ProductionsService.prototype, 'create')
      .mockResolvedValue({ ok: false, error: { kind: 'failed', message: '' } }),
    remove: vi
      .spyOn(ProductionsService.prototype, 'remove')
      .mockResolvedValue({ ok: false, error: { kind: 'not-found', message: '' } }),
    poster: vi.spyOn(ProductionsService.prototype, 'poster').mockResolvedValue({ ok: true, value: null }),
    rename: vi
      .spyOn(ProductionsService.prototype, 'rename')
      .mockResolvedValue({ ok: false, error: { kind: 'not-found', message: '' } }),
    reorder: vi
      .spyOn(ProductionsService.prototype, 'reorder')
      .mockResolvedValue({ ok: false, error: { kind: 'not-found', message: '' } }),
    renders: vi
      .spyOn(ProductionsService.prototype, 'renders')
      .mockResolvedValue({ ok: false, error: { kind: 'not-found', message: '' } }),
    render: vi
      .spyOn(ProductionsService.prototype, 'render')
      .mockResolvedValue({ ok: false, error: { kind: 'not-found', message: '' } }),
    media: vi
      .spyOn(ProductionsService.prototype, 'media')
      .mockResolvedValue({ ok: false, error: { kind: 'not-found', message: '' } }),
    reveal: vi.spyOn(ProductionsService.prototype, 'reveal').mockResolvedValue({ ok: true, value: null }),
    updateBrief: vi
      .spyOn(ProductionsService.prototype, 'updateBrief')
      .mockResolvedValue({ ok: false, error: { kind: 'not-found', message: '' } }),
    updateBrandKit: vi
      .spyOn(ProductionsService.prototype, 'updateBrandKit')
      .mockResolvedValue({ ok: false, error: { kind: 'not-found', message: '' } }),
    libraryImages: vi.spyOn(ProductionsService.prototype, 'libraryImages').mockResolvedValue({ ok: true, value: [] }),
    image: vi.spyOn(ProductionsService.prototype, 'image').mockResolvedValue({ ok: true, value: null }),
    editor: vi
      .spyOn(ProductionsService.prototype, 'editor')
      .mockResolvedValue({ ok: false, error: { kind: 'not-found', message: '' } }),
    saveTimeline: vi
      .spyOn(ProductionsService.prototype, 'saveTimeline')
      .mockResolvedValue({ ok: false, error: { kind: 'not-found', message: '' } }),
    saveShots: vi
      .spyOn(ProductionsService.prototype, 'saveShots')
      .mockResolvedValue({ ok: false, error: { kind: 'not-found', message: '' } }),
    action: vi
      .spyOn(ProductionsService.prototype, 'action')
      .mockResolvedValue({ ok: false, error: { kind: 'not-found', message: '' } }),
    variation: vi
      .spyOn(ProductionsService.prototype, 'variation')
      .mockResolvedValue({ ok: false, error: { kind: 'failed', message: '' } }),
    asset: vi
      .spyOn(ProductionsService.prototype, 'asset')
      .mockResolvedValue({ ok: false, error: { kind: 'not-found', message: '' } }),
    speechScript: vi.spyOn(ProductionsService.prototype, 'speechScript').mockResolvedValue({ ok: true, value: null }),
  };
  registerProductions({
    ipc: ipc as unknown as IpcMain,
    sessions: { scopeKey: () => scope } as unknown as SessionStore,
    media: { clearReusableBucket: vi.fn(async () => {}) } as unknown as MediaStore,
    auth: { getSessionBoundApiClient: () => (signedIn ? {} : null) } as unknown as AuthService,
  });
  return { handlers, spies };
}

let scope: string | null = 'account-a';
let signedIn = true;

const valid: Array<[keyof ReturnType<typeof setup>['spies'], string, unknown]> = [
  ['list', IPC_CHANNELS.productionsList, { skip: 20 }],
  ['get', IPC_CHANNELS.productionsGet, { id: ID }],
  ['create', IPC_CHANNELS.productionsCreate, { title: 'New', template: 'blank' }],
  ['remove', IPC_CHANNELS.productionsDelete, { id: ID }],
  ['poster', IPC_CHANNELS.productionsPoster, { id: ID }],
  ['rename', IPC_CHANNELS.productionsRename, { id: ID, title: 'New' }],
  ['reorder', IPC_CHANNELS.productionsReorder, { id: ID, trackId: 'v1', clipIds: ['a', 'b'] }],
  ['renders', IPC_CHANNELS.productionsRenders, { id: ID }],
  ['render', IPC_CHANNELS.productionsRender, { id: ID, outputIds: ['o1'] }],
  ['media', IPC_CHANNELS.productionsMedia, { fileId: ID }],
  ['reveal', IPC_CHANNELS.productionsReveal, { fileId: ID }],
  [
    'create',
    IPC_CHANNELS.productionsCreate,
    {
      title: 'Film',
      template: 'short_film',
      brief: { summary: 'A keeper', tone: 'Wistful' },
      sizing: { durationMs: 90_000, aspects: ['16:9', '9:16'] },
    },
  ],
  ['updateBrief', IPC_CHANNELS.productionsUpdateBrief, { id: ID, brief: { summary: 'Idea', productFileId: ID } }],
  [
    'updateBrandKit',
    IPC_CHANNELS.productionsUpdateBrandKit,
    {
      id: ID,
      brandKit: {
        logoFileId: ID,
        colors: ['#3366FF'],
        productFileIds: [ID],
        characters: [{ id: 'character-a', name: 'Ada', fileId: ID }],
      },
    },
  ],
  ['libraryImages', IPC_CHANNELS.productionsLibraryImages, { query: 'logo' }],
  ['image', IPC_CHANNELS.productionsImage, { fileId: ID }],
  ['editor', IPC_CHANNELS.productionsEditor, { id: ID }],
  ['saveTimeline', IPC_CHANNELS.productionsSaveTimeline, { id: ID, timeline: TIMELINE }],
  ['saveShots', IPC_CHANNELS.productionsSaveShots, { id: ID, shots: [{ id: 's1', title: 'Hook', fileIds: [] }] }],
  [
    'action',
    IPC_CHANNELS.productionsAction,
    { id: ID, action: { kind: 'regenerate_shot', shotId: 's1' }, runId: 'run-12345678' },
  ],
  ['variation', IPC_CHANNELS.productionsVariation, { body: VARIATION_BODY }],
  ['asset', IPC_CHANNELS.productionsAsset, { fileId: ID }],
  ['speechScript', IPC_CHANNELS.productionsSpeechScript, { fileId: ID }],
];

describe('productions upload image', () => {
  afterEach(() => {
    scope = 'account-a';
    signedIn = true;
    vi.mocked(pickAndUploadImage).mockReset();
  });

  it('answers with the uploaded file', async () => {
    vi.mocked(pickAndUploadImage).mockResolvedValue({ fileId: ID, name: 'shoe.png' });
    const { handlers } = setup();
    expect(await handlers.get(IPC_CHANNELS.productionsUploadImage)!({}, undefined)).toEqual({
      ok: true,
      value: { fileId: ID, name: 'shoe.png' },
    });
    const options = vi.mocked(pickAndUploadImage).mock.calls[0]![0];
    expect(options.stillCurrent()).toBe(true);
    scope = 'account-b';
    expect(options.stillCurrent()).toBe(false);
  });

  it('answers null when the dialog is cancelled', async () => {
    vi.mocked(pickAndUploadImage).mockResolvedValue(null);
    const { handlers } = setup();
    expect(await handlers.get(IPC_CHANNELS.productionsUploadImage)!({}, undefined)).toEqual({ ok: true, value: null });
  });

  it('turns an upload failure into a failed result', async () => {
    vi.mocked(pickAndUploadImage).mockRejectedValue(new Error('Choose a PNG, JPEG, or WebP image.'));
    const { handlers } = setup();
    expect(await handlers.get(IPC_CHANNELS.productionsUploadImage)!({}, undefined)).toEqual({
      ok: false,
      error: { kind: 'failed', message: 'Choose a PNG, JPEG, or WebP image.' },
    });
  });

  it('refuses when signed out without opening the dialog', async () => {
    signedIn = false;
    const { handlers } = setup();
    expect(await handlers.get(IPC_CHANNELS.productionsUploadImage)!({}, undefined)).toMatchObject({
      ok: false,
      error: { kind: 'signed-out' },
    });
    expect(pickAndUploadImage).not.toHaveBeenCalled();
  });
});

describe('productions add context', () => {
  it('answers a drop of more than 50 paths with a plain message', async () => {
    const { handlers } = setup();
    const paths = Array.from({ length: 51 }, (_, i) => `/tmp/file-${i}.png`);
    expect(await handlers.get(IPC_CHANNELS.productionsAddContext)!({}, { id: ID, paths })).toEqual({
      ok: false,
      error: { kind: 'failed', message: 'Add up to 50 files or folders at a time.' },
    });
  });
});

describe('registerProductions', () => {
  it.each(valid)('%s passes a valid request to the service', async (method, channel, request) => {
    const { handlers, spies } = setup();
    await handlers.get(channel)!({}, request);
    expect(spies[method]).toHaveBeenCalledWith(request);
  });

  it.each(valid)('%s rejects an extra key without calling the service', async (method, channel, request) => {
    const { handlers, spies } = setup();
    await expect(
      Promise.resolve().then(() => handlers.get(channel)!({}, { ...(request as object), extra: 1 }))
    ).rejects.toThrow();
    expect(spies[method]).not.toHaveBeenCalled();
  });

  it.each([
    [IPC_CHANNELS.productionsGet, { id: '../etc' }],
    [IPC_CHANNELS.productionsMedia, { fileId: 'not-an-id' }],
    [
      IPC_CHANNELS.productionsReorder,
      { id: ID, trackId: 'v1', clipIds: Array.from({ length: 501 }, (_, i) => `c${i}`) },
    ],
    [IPC_CHANNELS.productionsReorder, { id: ID, trackId: 'v/1', clipIds: ['a'] }],
    [IPC_CHANNELS.productionsRender, { id: ID, outputIds: [] }],
    [IPC_CHANNELS.productionsRename, { id: ID, title: '   ' }],
    [IPC_CHANNELS.productionsCreate, { title: 'x', template: 'not-a-template' }],
    [IPC_CHANNELS.productionsCreate, { title: '  ', template: 'blank' }],
    [IPC_CHANNELS.productionsDelete, { id: '../etc' }],
    [
      IPC_CHANNELS.productionsCreate,
      { title: 'x', template: 'short_film', sizing: { durationMs: 45_000, aspects: ['16:9'] } },
    ],
    [
      IPC_CHANNELS.productionsCreate,
      { title: 'x', template: 'short_film', sizing: { durationMs: 60_000, aspects: [] } },
    ],
    [
      IPC_CHANNELS.productionsCreate,
      { title: 'x', template: 'short_film', sizing: { durationMs: 60_000, aspects: ['16:9', '16:9'] } },
    ],
    [IPC_CHANNELS.productionsUpdateBrief, { id: ID, brief: { summary: 'x'.repeat(4001) } }],
    [IPC_CHANNELS.productionsUpdateBrief, { id: ID, brief: { productFileId: '../etc' } }],
    [IPC_CHANNELS.productionsUpdateBrandKit, { id: ID, brandKit: { colors: ['red'] } }],
    [IPC_CHANNELS.productionsUpdateBrandKit, { id: ID, brandKit: { colors: Array(9).fill('#000000') } }],
    [IPC_CHANNELS.productionsLibraryImages, { query: '   ' }],
    [IPC_CHANNELS.productionsImage, { fileId: 'not-an-id' }],
    [IPC_CHANNELS.productionsSaveTimeline, { id: ID, timeline: { ...TIMELINE, durationMs: -1 } }],
    [IPC_CHANNELS.productionsAction, { id: ID, action: { kind: 'regenerate_shot', shotId: 's1' }, runId: 'x' }],
    [IPC_CHANNELS.productionsAction, { id: ID, action: { kind: 'delete_everything' }, runId: 'run-12345678' }],
    [IPC_CHANNELS.productionsAsset, { fileId: '../etc' }],
    [IPC_CHANNELS.productionsVariation, { body: { title: '', template: 'blank' } }],
  ])('rejects a malformed request on %s', async (channel, request) => {
    const { handlers } = setup();
    await expect(Promise.resolve().then(() => handlers.get(channel)!({}, request))).rejects.toThrow();
  });
});
