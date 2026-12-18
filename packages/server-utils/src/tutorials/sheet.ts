import { createHash } from 'node:crypto';
import type { TutorialRequest } from './routes/types';
import {
  FabFileSourceType,
  GENERATED_ASSET_GENERATOR_TAG,
  GENERATED_ASSET_TAG,
  KnowledgeType,
} from '@bike4mind/common';
import { adminSettingsRepository } from '@bike4mind/database/models/infra/ops/AdminSettingsModel';
import { dataLakeAccessGrantRepository } from '@bike4mind/database/models/ai/DataLakeAccessGrantModel';
import { dataLakeRepository } from '@bike4mind/database/models/ai/DataLakeModel';
import { FabFile, fabFileChunkRepository, fabFileRepository } from '@bike4mind/database/models/content/FabFileModel';
import { organizationRepository } from '@bike4mind/database/models/infra/admin/OrganizationModel';
import { sessionRepository } from '@bike4mind/database/models/auth/SessionModel';
import { User, userRepository } from '@bike4mind/database/models/auth/UserModel';
import { withTransaction } from '@bike4mind/db-core';
import { createFabFile } from '@bike4mind/services/fabFileService/create';
import { deleteFabFile } from '@bike4mind/services/fabFileService/delete';
import { getFilesStorage } from '../utils/storage/index';
import { TUTORIAL_MEDIA_EXTENSIONS, type TutorialMedia, type TutorialModule } from './types';
import { mediaContentPrefix, sheetContentPrefix } from './sheetTags';

// Each copy the user deletes or renames uses a slot up.
const SLOT_WINDOW = 32;
const SLOT_LIMIT = 8 * SLOT_WINDOW;
const CLAIM_ATTEMPTS = 4;

type SheetModule = TutorialModule & { sheet: NonNullable<TutorialModule['sheet']> };
type MediaModule = TutorialModule & { media: TutorialMedia };

/** One file a module seeds into the learner's files, as the slot logic sees it: its sheet or its sample media. */
interface SeedFile {
  name: string;
  retired: readonly string[];
  /** The prefix of the content-digest tags this kind of copy carries. */
  contentPrefix: string;
  /** The content-digest tag a copy holding this content carries. */
  contentTag: string;
  /** Whether a copy with no content tag counts as current; only sheets predate content tags. */
  untaggedIsCurrent: boolean;
  content: string | Buffer;
  mimeType: string;
  extension: string;
  /** Tags beyond the copy and content tags, such as the ones that list a sample image with the user's generations. */
  extraTags: readonly string[];
}

type SlotRow = { _id: unknown; fileName: string; deletedAt?: Date | null; tags?: { name: string }[] };

export interface SheetConfig {
  /** Names the user's copies: `<tag>:<moduleId>` marks a copy, `<tag>-csv:<digest>` the content it holds. */
  tag: string;
  /** Whether a copy issued before content tags existed counts as current for this module. Defaults to stale. */
  legacyCopyIsCurrent?: (module: TutorialModule) => boolean;
}

const digest = (content: string | Buffer) => createHash('sha256').update(content).digest('hex').slice(0, 16);

export const sheetContentTag = (tag: string, csv: string) => `${sheetContentPrefix(tag)}${digest(csv)}`;

export const mediaContentTag = (tag: string, bytes: Buffer) => `${mediaContentPrefix(tag)}${digest(bytes)}`;

/**
 * The sheet as a seed. A copy issued before content tags existed has none; a repo module's is taken as current
 * so its learners are not re-issued, a draft's as stale.
 */
function sheetSeed(config: SheetConfig, module: SheetModule): SeedFile {
  return {
    name: module.sheet.name,
    retired: module.sheet.retired ?? [],
    contentPrefix: sheetContentPrefix(config.tag),
    contentTag: sheetContentTag(config.tag, module.sheet.csv),
    untaggedIsCurrent: config.legacyCopyIsCurrent?.(module) ?? false,
    content: module.sheet.csv,
    mimeType: 'text/csv',
    extension: 'csv',
    extraTags: [],
  };
}

function mediaSeed(config: SheetConfig, module: MediaModule): SeedFile {
  const bytes = Buffer.from(module.media.base64, 'base64');
  return {
    name: module.media.name,
    retired: module.media.retired ?? [],
    contentPrefix: mediaContentPrefix(config.tag),
    contentTag: mediaContentTag(config.tag, bytes),
    untaggedIsCurrent: false,
    content: bytes,
    mimeType: module.media.mimeType,
    extension: TUTORIAL_MEDIA_EXTENSIONS[module.media.mimeType],
    // The tags saveGeneratedAsset writes, so the Library's Generated filter and Studio's image lists include it.
    extraTags: [GENERATED_ASSET_TAG, GENERATED_ASSET_GENERATOR_TAG.image],
  };
}

/** Whether a copy holds the seed's content as it stands. */
function holdsContent(seed: SeedFile, copy: Pick<SlotRow, 'tags'>): boolean {
  const content = (copy.tags ?? []).filter(t => t.name.startsWith(seed.contentPrefix));
  if (content.length === 0) return seed.untaggedIsCurrent;
  return content.some(t => t.name === seed.contentTag);
}

export interface EnsureSheetOptions {
  /**
   * A fresh run: the kept copy is restamped as just made, so it is the first one the File Browser lists
   * (Recent is newest first by createdAt), above any same-named file of the user's own.
   */
  toTop?: boolean;
}

/**
 * The user's one copy of the module's sheet: the oldest live copy under the current name holding the current
 * CSV, else a new one in the first free slot. Twins and older content under the current name, and copies under
 * a retired name, go. A copy the user renamed keeps the tag but is theirs now, so it stays.
 */
export function ensureTutorialSheet(
  config: SheetConfig,
  req: TutorialRequest,
  module: SheetModule,
  options: EnsureSheetOptions = {}
): Promise<string> {
  return ensureSeed(config, req, module.id, sheetSeed(config, module), options);
}

/** The user's one copy of the module's sample media, kept the same way as its sheet. */
export function ensureTutorialMedia(
  config: SheetConfig,
  req: TutorialRequest,
  module: MediaModule,
  options: EnsureSheetOptions = {}
): Promise<string> {
  return ensureSeed(config, req, module.id, mediaSeed(config, module), options);
}

// A module's sheet and media share its copy tag; each looks only at copies under its own names, so neither
// removes the other.
async function ensureSeed(
  config: SheetConfig,
  req: TutorialRequest,
  moduleId: string,
  seed: SeedFile,
  options: EnsureSheetOptions
): Promise<string> {
  const userId = req.user!.id;
  const tag = `${config.tag}:${moduleId}`;
  const copies = await FabFile.find({ userId, 'tags.name': tag, deletedAt: null })
    .select('_id fileName tags')
    .sort({ _id: 1 })
    .lean<SlotRow[]>();

  const current = copies.find(copy => copy.fileName === seed.name && holdsContent(seed, copy));
  const keep = current ? String(current._id) : await claimSeed(req, seed, tag);
  if (current && options.toTop) {
    // Restamped rather than reissued: one copy, no slot spent, and earlier sessions keep their attachment.
    await FabFile.updateOne({ _id: keep, userId }, { $set: { createdAt: new Date() } }, { overwriteImmutable: true })
      .exec()
      .catch(err => req.logger.warn('Could not move a tutorial file to the top of Recent', { fileId: keep, err }));
  }
  const retired = new Set(seed.retired);
  for (const stale of copies) {
    if (String(stale._id) === keep) continue;
    if (stale.fileName !== seed.name && !retired.has(stale.fileName)) continue;
    await deleteSeed(req, String(stale._id)).catch(err =>
      req.logger.warn('Could not remove a stale tutorial file', { fileId: String(stale._id), err })
    );
  }
  return keep;
}

/**
 * A copy's _id is fixed by user, module, name and slot, so two requests that both find no copy insert the
 * same key and the database turns one away. That one adopts the winner's copy.
 */
export function tutorialSheetSlotId(userId: string, tag: string, fileName: string, slot: number): string {
  return createHash('sha256').update(`${userId}\n${tag}\n${fileName}\n${slot}`).digest('hex').slice(0, 24);
}

async function claimSeed(req: TutorialRequest, seed: SeedFile, tag: string): Promise<string> {
  const name = seed.name;
  let first = 0;
  for (let attempt = 0; attempt < CLAIM_ATTEMPTS && first < SLOT_LIMIT;) {
    const slots = Array.from({ length: SLOT_WINDOW }, (_, n) =>
      tutorialSheetSlotId(req.user!.id, tag, name, first + n)
    );
    // Deleted rows still hold their key, so the look includes them.
    const taken = await FabFile.find({ _id: { $in: slots } })
      .setOptions({ includeDeleted: true })
      .select('_id fileName deletedAt tags')
      .lean<SlotRow[]>();
    const won = taken.find(
      row => !row.deletedAt && row.fileName === name && row.tags?.some(t => t.name === tag) && holdsContent(seed, row)
    );
    if (won) return String(won._id);
    const used = new Set(taken.map(row => String(row._id)));
    const free = slots.find(id => !used.has(id));
    if (!free) {
      first += SLOT_WINDOW;
      continue;
    }
    try {
      await createSeed(req, seed, tag, free);
      return free;
    } catch (err) {
      if (!lostTheKey(err)) throw err;
      attempt++;
    }
  }
  throw new Error(`Tutorial file ${name} was not created`);
}

// 11000 once the other insert committed; 112 while its transaction was still open.
function lostTheKey(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === 11000 || code === 112;
}

async function createSeed(req: TutorialRequest, seed: SeedFile, tag: string, id: string): Promise<void> {
  const userId = req.user!.id;
  await withTransaction(() =>
    createFabFile(
      userId,
      {
        fileName: seed.name,
        mimeType: seed.mimeType,
        contentType: seed.mimeType,
        fileSize: Buffer.byteLength(seed.content),
        type: KnowledgeType.FILE,
        content: seed.content,
        tags: [tag, seed.contentTag, ...seed.extraTags].map(name => ({ name, strength: 1 })),
      },
      {
        // Racers for one slot write the same object, so the one turned away leaves nothing behind.
        objectKey: `${id}.${seed.extension}`,
        db: {
          adminSettings: adminSettingsRepository,
          fabFiles: { create: async data => (await FabFile.create({ ...data, _id: id })) as never },
          users: User,
          organizations: organizationRepository,
          dataLakes: dataLakeRepository,
          dataLakeAccessGrants: dataLakeAccessGrantRepository,
        },
        dropRefusedPrefixArmJoins: true,
        logger: req.logger,
        storage: {
          upload: async (filepath, content, option) => {
            await getFilesStorage().upload(content, filepath, {
              ContentType: option?.ContentType || 'text/plain',
              ContentLength: option?.ContentLength || Buffer.byteLength(content, 'utf8'),
            });
            return filepath;
          },
          generateSignedUrl: (
            filepath: string,
            expireInSeconds: number,
            mode?: 'get' | 'put',
            options?: { ContentLength?: number }
          ) =>
            getFilesStorage().getSignedUrl(filepath, mode ?? 'get', {
              expiresIn: expireInSeconds,
              ContentLength: options?.ContentLength,
            }),
        },
        provenance: { sourceType: FabFileSourceType.MANUAL_UPLOAD },
      }
    )
  );
}

// Core's delete also unlinks the file from the user's sessions and removes its stored object. Project and
// system-file references are left for core's own scrub.
async function deleteSeed(req: TutorialRequest, fileId: string): Promise<void> {
  await withTransaction(session =>
    deleteFabFile(
      req.user!.id,
      { id: fileId },
      {
        db: {
          fabFiles: fabFileRepository,
          users: userRepository,
          sessions: sessionRepository,
          fabFileChunks: fabFileChunkRepository,
        },
        storage: getFilesStorage(),
        session,
        logger: req.logger,
      }
    )
  );
}

/** The sheet and sample media ensurers for one owner's copies. */
export function tutorialSheets(config: SheetConfig) {
  return {
    ensure: (req: TutorialRequest, module: SheetModule, options?: EnsureSheetOptions) =>
      ensureTutorialSheet(config, req, module, options),
    ensureMedia: (req: TutorialRequest, module: MediaModule, options?: EnsureSheetOptions) =>
      ensureTutorialMedia(config, req, module, options),
  };
}
