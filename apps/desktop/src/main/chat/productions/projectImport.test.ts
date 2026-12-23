import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StudioBrandKit, StudioCompositionResponse } from '@bike4mind/common';
import { MediaApiClient } from '../media/MediaApiClient';
import { setLinkedFolder } from './linkedFolder';
import { importProject, projectScanFor, uploadProjectLogo, withProjectReferences } from './projectImport';
import { configureProjectRefsStore, getProjectRefs } from './projectRefs';
import { clearProjectScanCache } from './projectScan';

vi.mock('electron', () => ({ dialog: { showOpenDialog: vi.fn() } }));

const ID = 'b'.repeat(24);
const [S1, S2, LOGO, OWN, OLD] = ['1', '2', '3', '4', '5'].map(c => c.repeat(24)) as [
  string,
  string,
  string,
  string,
  string,
];
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]);
const api = {} as ConstructorParameters<typeof MediaApiClient>[0];

const cleanup: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  setLinkedFolder(ID, null);
  configureProjectRefsStore(null);
  clearProjectScanCache();
  await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

async function site(): Promise<string> {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'project-import-')));
  cleanup.push(base);
  const root = join(base, 'site');
  await mkdir(join(root, 'public'), { recursive: true });
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'trailmap', description: 'Plan hikes.' }));
  await writeFile(join(root, 'index.html'), '<title>Trailmap</title><h1>Find your trail</h1>');
  await writeFile(join(root, 'public/logo.png'), PNG);
  await writeFile(join(base, 'outside.png'), PNG);
  return root;
}

const kit = (overrides: Partial<StudioBrandKit> = {}): StudioBrandKit => ({
  colors: ['#000000'],
  productFileIds: [],
  characters: [],
  ...overrides,
});

describe('withProjectReferences', () => {
  it('puts screenshots best first, then the logo, then the user images, replacing an earlier import', () => {
    const next = withProjectReferences(
      kit({ productFileIds: [OLD, OWN], fontFamily: 'Arial' }),
      { screens: [OLD], logo: null },
      { screens: [S1, S2], logo: LOGO },
      { colors: ['#22aa77'] }
    );
    expect(next.productFileIds).toEqual([S1, S2, LOGO, OWN]);
    expect(next.logoFileId).toBe(LOGO);
    expect(next.colors).toEqual(['#22AA77']);
    expect(next.fontFamily).toBe('Arial');
  });

  it('never pushes out the user images when the kit is full', () => {
    const own = Array.from({ length: 20 }, (_, i) => i.toString(16).padStart(24, 'a'));
    const full = withProjectReferences(
      kit({ productFileIds: own }),
      { screens: [], logo: null },
      { screens: [S1], logo: null },
      { colors: [] }
    );
    expect(full.productFileIds).toEqual(own);
    const roomForOne = withProjectReferences(
      kit({ productFileIds: own.slice(0, 19) }),
      { screens: [], logo: null },
      { screens: [S1, S2], logo: LOGO },
      { colors: [] }
    );
    expect(roomForOne.productFileIds).toEqual([S1, ...own.slice(0, 19)]);
  });

  it('carries an earlier import forward only while the kit still holds it, and keeps a logo the user picked', () => {
    const removed = withProjectReferences(
      kit({ productFileIds: [OWN], logoFileId: OWN }),
      { screens: [S1, S2], logo: LOGO },
      { screens: null, logo: null },
      { colors: [] }
    );
    expect(removed.productFileIds).toEqual([OWN]);
    expect(removed.logoFileId).toBe(OWN);
    const kept = withProjectReferences(
      kit({ productFileIds: [S2, OWN], logoFileId: LOGO }),
      { screens: [S1, S2], logo: LOGO },
      { screens: null, logo: null },
      { colors: [] }
    );
    expect(kept.productFileIds).toEqual([S2, OWN]);
    expect(kept.logoFileId).toBe(LOGO);
  });

  it('keeps the existing colours when none are accepted', () => {
    const next = withProjectReferences(kit(), { screens: [], logo: null }, { screens: [], logo: null }, { colors: [] });
    expect(next.colors).toEqual(['#000000']);
  });
});

describe('uploadProjectLogo', () => {
  it('uploads a logo inside the folder and refuses one that leads out', async () => {
    const root = await site();
    const upload = vi
      .spyOn(MediaApiClient.prototype, 'uploadFile')
      .mockResolvedValue({ id: LOGO } as Awaited<ReturnType<MediaApiClient['uploadFile']>>);
    const files = new MediaApiClient(api);
    expect(await uploadProjectLogo(root, join(root, 'public/logo.png'), files)).toBe(LOGO);
    expect(upload).toHaveBeenCalledWith('logo.png', 'image/png', expect.any(Buffer));
    await symlink(join(root, '../outside.png'), join(root, 'public/link.png'));
    await expect(uploadProjectLogo(root, join(root, 'public/link.png'), files)).rejects.toThrow('outside');
  });
});

describe('importProject', () => {
  it('scans with no folder answers null', async () => {
    expect(await projectScanFor(ID)).toBeNull();
  });

  it('uploads stills and the logo and saves them first in productFileIds', async () => {
    const root = await site();
    setLinkedFolder(ID, root);
    expect(await projectScanFor(ID)).toMatchObject({ name: 'Trailmap', logoName: 'logo.png', hasPage: true });
    const ids = [S1, S2, LOGO];
    vi.spyOn(MediaApiClient.prototype, 'uploadFile').mockImplementation(
      async () => ({ id: ids.shift() }) as Awaited<ReturnType<MediaApiClient['uploadFile']>>
    );
    const composition = {
      brandKit: kit({ productFileIds: [OWN] }),
      timeline: { outputs: [{ aspectRatio: '9:16' }] },
    } as unknown as StudioCompositionResponse;
    const update = vi.fn(async (_id: string, patch: { brandKit: StudioBrandKit }) => ({
      ...composition,
      brandKit: patch.brandKit,
    }));
    const capture = vi.fn(async () => [PNG, PNG]);
    const result = await importProject(
      { id: ID, colors: ['#22AA77'], fontFamily: 'Inter', logo: true, screenshots: true },
      {
        api,
        productions: { get: vi.fn(async () => composition), update } as never,
        capture,
        stillCurrent: () => true,
      }
    );
    expect(capture).toHaveBeenCalledWith(expect.objectContaining({ aspectRatio: '9:16' }));
    expect(result.skipped).toEqual([]);
    expect(update.mock.calls[0]![1].brandKit).toMatchObject({
      productFileIds: [S1, S2, LOGO, OWN],
      logoFileId: LOGO,
      colors: ['#22AA77'],
      fontFamily: 'Inter',
    });
    expect(getProjectRefs(ID)).toEqual({ screens: [S1, S2], logo: LOGO });
  });

  it('reports screenshots that did not fit and keeps every user image', async () => {
    const root = await site();
    setLinkedFolder(ID, root);
    const own = Array.from({ length: 20 }, (_, i) => i.toString(16).padStart(24, 'a'));
    vi.spyOn(MediaApiClient.prototype, 'uploadFile').mockResolvedValue({ id: S1 } as Awaited<
      ReturnType<MediaApiClient['uploadFile']>
    >);
    const composition = {
      brandKit: kit({ productFileIds: own }),
      timeline: { outputs: [] },
    } as unknown as StudioCompositionResponse;
    const update = vi.fn(async (_id: string, patch: { brandKit: StudioBrandKit }) => ({
      ...composition,
      brandKit: patch.brandKit,
    }));
    const result = await importProject(
      { id: ID, colors: [], logo: false, screenshots: true },
      {
        api,
        productions: { get: vi.fn(async () => composition), update } as never,
        capture: vi.fn(async () => [PNG]),
        stillCurrent: () => true,
      }
    );
    expect(update.mock.calls[0]![1].brandKit.productFileIds).toEqual(own);
    expect(result.refs.screens).toEqual([]);
    expect(result.skipped).toEqual([expect.stringMatching(/^Screenshots: 1 not added; .*your own images were kept/)]);
  });

  it('uploads the folder screenshots when there is no static page', async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'project-import-')));
    cleanup.push(base);
    const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0]);
    await mkdir(join(base, 'apps/web/public'), { recursive: true });
    await mkdir(join(base, 'docs-site/static/img'), { recursive: true });
    await writeFile(join(base, 'apps/web/public/app-screenshot.png'), PNG);
    await writeFile(join(base, 'apps/web/public/demo.jpg'), JPEG);
    await writeFile(join(base, 'docs-site/static/img/logo.png'), PNG);
    setLinkedFolder(ID, base);
    expect(await projectScanFor(ID)).toMatchObject({
      hasPage: false,
      logoName: 'logo.png',
      screenNames: ['app-screenshot.png', 'demo.jpg'],
    });
    const ids = [S1, S2];
    const upload = vi
      .spyOn(MediaApiClient.prototype, 'uploadFile')
      .mockImplementation(async () => ({ id: ids.shift() }) as Awaited<ReturnType<MediaApiClient['uploadFile']>>);
    const composition = { brandKit: kit(), timeline: { outputs: [] } } as unknown as StudioCompositionResponse;
    const update = vi.fn(async (_id: string, patch: { brandKit: StudioBrandKit }) => ({
      ...composition,
      brandKit: patch.brandKit,
    }));
    const capture = vi.fn();
    const result = await importProject(
      { id: ID, colors: [], logo: false, screenshots: true },
      { api, productions: { get: vi.fn(async () => composition), update } as never, capture, stillCurrent: () => true }
    );
    expect(capture).not.toHaveBeenCalled();
    expect(result.skipped).toEqual([]);
    expect(upload.mock.calls.map(([name, mime]) => [name, mime])).toEqual([
      ['project-screen-1.png', 'image/png'],
      ['project-screen-2.jpg', 'image/jpeg'],
    ]);
    expect(update.mock.calls[0]![1].brandKit.productFileIds).toEqual([S1, S2]);
  });

  it('says so when the folder has neither a page nor screenshots', async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'project-import-')));
    cleanup.push(base);
    await writeFile(join(base, 'package.json'), '{}');
    setLinkedFolder(ID, base);
    const composition = { brandKit: kit(), timeline: { outputs: [] } } as unknown as StudioCompositionResponse;
    const result = await importProject(
      { id: ID, colors: [], logo: false, screenshots: true },
      {
        api,
        productions: { get: vi.fn(async () => composition), update: vi.fn(async () => composition) } as never,
        capture: vi.fn(),
        stillCurrent: () => true,
      }
    );
    expect(result.skipped).toEqual(['Screenshots: the folder has no static page to load and no screenshot images.']);
  });

  it('still saves the theme when the page cannot be captured', async () => {
    const root = await site();
    setLinkedFolder(ID, root);
    const composition = { brandKit: kit(), timeline: { outputs: [] } } as unknown as StudioCompositionResponse;
    const update = vi.fn(async () => composition);
    const result = await importProject(
      { id: ID, colors: [], logo: false, screenshots: true },
      {
        api,
        productions: { get: vi.fn(async () => composition), update } as never,
        capture: vi.fn(async () => {
          throw new Error('The page took too long to load.');
        }),
        stillCurrent: () => true,
      }
    );
    expect(result.skipped).toEqual(['Screenshots: The page took too long to load.']);
    expect(update).toHaveBeenCalledTimes(1);
  });
});
