import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sceneLookFor, type SceneLookDeps } from './sceneLook';

const ID = 'f'.repeat(24);
const [LOGO, SAVED, ADDED, REMOVED, PDF] = ['a', 'b', 'c', 'd', 'e'].map(letter => letter.repeat(24)) as [
  string,
  string,
  string,
  string,
  string,
];
let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'scene-look-'));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

function deps(overrides: Record<string, unknown> = {}): SceneLookDeps {
  return {
    client: {
      get: async () => ({
        template: 'ad_campaign',
        brief: {},
        brandKit: { colors: ['#2f6b4a'], productFileIds: [SAVED], logoFileId: LOGO },
      }),
    },
    files: {
      getFile: async () => ({ mime_type: 'image/png', file_size: 5, download_url: '/x', moderation_status: 'clean' }),
      fetchGenerated: async () => ({ bytes: Buffer.from('bytes'), contentType: 'image/png' }),
    },
    contextFiles: async () => [
      { fileId: ADDED, name: 'cart.png', image: true },
      { fileId: REMOVED, name: 'old.png', image: true, saved: true },
      { fileId: PDF, name: 'spec.pdf', image: false },
    ],
    store: { productImagesDirectory: async () => dir },
    warn: vi.fn(),
    ...overrides,
  } as unknown as SceneLookDeps;
}

describe('sceneLookFor', () => {
  it('gathers the brand colours, the logo and every product image still on the production', async () => {
    const { colors, images } = await sceneLookFor(ID, 'cinematic', deps());
    expect(colors).toEqual(['#2f6b4a']);
    expect((await images!.list()).items).toEqual([
      { path: `product-images/logo-${LOGO}.png`, name: 'Logo' },
      { path: `product-images/${SAVED}.png`, name: 'Product image 1' },
      { path: `product-images/${ADDED}.png`, name: 'cart.png' },
    ]);
  });

  it('keeps the look when the production and its context cannot be read', async () => {
    const fail = async () => Promise.reject(new Error('gone'));
    const warn = vi.fn();
    expect(await sceneLookFor(ID, 'cinematic', deps({ client: { get: fail }, contextFiles: fail, warn }))).toEqual({
      id: 'cinematic',
      colors: [],
    });
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('offers no images when nothing can be kept here', async () => {
    expect(await sceneLookFor(ID, 'cinematic', deps({ store: undefined }))).not.toHaveProperty('images');
  });
});
