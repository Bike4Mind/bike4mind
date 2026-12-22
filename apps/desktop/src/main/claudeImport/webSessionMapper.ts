import { createHash } from 'node:crypto';
import type { ChatMessage, ChatToolCall, ChatWebFile, ChatWebMedia, ChatWebParts } from '@shared/chat';
import { IMPORTED_MESSAGE_PREFIX } from '@shared/claudeImport';
import { capOutput } from '../chat/tools/types';
import { MAX_IMPORTED_TEXT_CHARS } from './claudeCodeMapper';
import { presentWebReply, webFileIdsOf, webMediaOfQuest, webToolCallsOf } from './webReplyParts';

/**
 * Bike4Mind web notebooks (`GET /api/sessions`) and their quests (`GET /api/sessions/{id}/chat`)
 * mapped onto the desktop's message model. Each quest becomes its prompt, with the ids of the files
 * attached to it, and its reply: the server's tool steps, the prose, its artifacts and the keys of
 * the media it generated (webReplyParts.ts). Files and media are fetched only when viewed.
 */

const PREFIX = IMPORTED_MESSAGE_PREFIX['b4m-web'];
/** Mongo ObjectIds in practice; anything outside this never becomes part of a session id. */
const SOURCE_ID = /^[A-Za-z0-9_-]{1,40}$/;
/** Quest types that are the user talking; system, oob and error rows are app-written. */
const CONVERSATION_TYPES = new Set(['message', 'voice_transcript']);

export interface WebNotebook {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  /** Changes whenever the notebook does; compared with the cursor to decide whether to read it. */
  version: string;
  /** The model the web last answered in it with; what a synced copy starts on. */
  lastUsedModel?: string;
}

export interface MappedQuests {
  messages: ChatMessage[];
  /** False while a reply is still being written, so the next sync reads the notebook again. */
  settled: boolean;
  /** The model each reply's quest records, by reply message id; see carryWebParts. */
  replyModels: ReadonlyMap<string, string>;
}

type Json = Record<string, unknown>;

function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function iso(value: unknown): string | undefined {
  const text = str(value);
  return text && !Number.isNaN(Date.parse(text)) ? new Date(text).toISOString() : undefined;
}

export function sourceIdOf(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Json;
  const id = str(raw.id) ?? str(raw._id);
  return id && SOURCE_ID.test(id) ? id : undefined;
}

/** Null when the list row is not a notebook this importer can read. */
export function readNotebook(raw: unknown): WebNotebook | null {
  if (!raw || typeof raw !== 'object') return null;
  const row = raw as Json;
  const id = sourceIdOf(row);
  if (!id) return null;
  const updated = iso(row.updatedAt);
  const lastUpdated = iso(row.lastUpdated);
  const createdAt = iso(row.firstCreated) ?? iso(row.createdAt) ?? lastUpdated ?? updated ?? new Date(0).toISOString();
  const updatedAt =
    [updated, lastUpdated]
      .filter((value): value is string => !!value)
      .sort()
      .at(-1) ?? createdAt;
  const name = str(row.name)?.trim() || 'Untitled notebook';
  const lastUsedModel = str(row.lastUsedModel)?.trim();
  return {
    id,
    name,
    createdAt,
    updatedAt,
    version: webNotebookVersion(lastUpdated ?? updated ?? '', name),
    ...(lastUsedModel ? { lastUsedModel } : {}),
  };
}

/**
 * When a list row last changed and whether it is a tombstone. Null when the row has no `updatedAt`,
 * which is how a server older than the `updated_since` change feed shows itself.
 */
export function readChangeStamp(raw: unknown): { changedAt: string; deleted: boolean } | null {
  if (!raw || typeof raw !== 'object') return null;
  const row = raw as Json;
  const changedAt = iso(row.updatedAt);
  return changedAt ? { changedAt, deleted: !!row.deletedAt } : null;
}

/** Marks the current-form version; anything else is a legacy cursor (see needsWebImport). */
export const WEB_VERSION_PREFIX = 'v3|';

/**
 * What the desktop copy mirrors: its quests, which move `lastUpdated`, and its title. The title is
 * hashed in because auto-naming writes the name after the turn without moving `lastUpdated`.
 */
function webNotebookVersion(lastUpdated: string, name: string): string {
  const nameTag = createHash('sha256').update(name).digest('hex').slice(0, 12);
  return `${WEB_VERSION_PREFIX}${lastUpdated}|${nameTag}`;
}

function replyOf(quest: Json): string {
  const reply = str(quest.reply);
  if (reply?.trim()) return reply.trim();
  const replies = Array.isArray(quest.replies) ? quest.replies : [];
  return (replies.find(entry => typeof entry === 'string' && entry.trim()) as string | undefined)?.trim() ?? '';
}

/**
 * A quest's reply as a Desktop message. Shared with the live updates (WebLiveUpdates), which
 * write the reply so far from websocket frames under the same id and shape.
 */
export function webReplyMessage(
  questId: string,
  reply: string,
  createdAt: string,
  /** `streaming` defaults to true: the live-update path calls this with the reply so far. */
  parts: { toolCalls?: ChatToolCall[]; media?: ChatWebMedia[]; streaming?: boolean } = {}
): ChatMessage {
  const presented = presentWebReply(questId, reply, parts.streaming ?? true);
  const content = capOutput(presented.content, MAX_IMPORTED_TEXT_CHARS);
  const toolCalls = parts.toolCalls ?? [];
  const media = parts.media ?? [];
  return {
    id: `${PREFIX}${questId}-r`,
    role: 'assistant',
    content,
    createdAt,
    // The server ran its tools before it wrote the reply, so their rows come first.
    rounds: [
      ...(toolCalls.length > 0 ? [{ text: '', toolCallIds: toolCalls.map(call => call.id) }] : []),
      { text: content, toolCallIds: [] },
    ],
    ...(toolCalls.length > 0 ? { toolCalls } : {}),
    ...(presented.artifacts.length > 0 ? { artifacts: presented.artifacts } : {}),
    web: { questId, ...(media.length > 0 ? { media } : {}) },
  };
}

/** Quests in ascending order, as the chat route sorts them. */
export function mapQuests(quests: readonly unknown[], fallbackAt: string): MappedQuests {
  const messages: ChatMessage[] = [];
  const seen = new Set<string>();
  const replyModels = new Map<string, string>();
  let settled = true;
  for (const entry of quests) {
    if (!entry || typeof entry !== 'object') continue;
    const quest = entry as Json;
    const id = sourceIdOf(quest);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    if (quest.status === 'running') settled = false;
    if (quest.deletedAt || !CONVERSATION_TYPES.has(str(quest.type) ?? 'message')) continue;
    const at = iso(quest.timestamp) ?? iso(quest.createdAt) ?? fallbackAt;
    const prompt = str(quest.prompt)?.trim() ?? '';
    const files = webFileIdsOf(quest).map<ChatWebFile>(fileId => ({ id: fileId }));
    if (prompt || files.length > 0) {
      messages.push({
        id: `${PREFIX}${id}-p`,
        role: 'user',
        content: capOutput(prompt, MAX_IMPORTED_TEXT_CHARS),
        createdAt: at,
        web: { questId: id, ...(files.length > 0 ? { files } : {}) },
      });
    }
    const reply = webReplyOfQuest(id, quest, iso(quest.updatedAt) ?? at);
    if (!reply) continue;
    messages.push(reply);
    const model = recordedModelOf(quest);
    if (model) replyModels.set(reply.id, model);
  }
  return { messages, settled, replyModels };
}

function recordedModelOf(quest: Json): string | undefined {
  const meta = quest.promptMeta as { model?: { name?: unknown } } | null | undefined;
  return str(meta?.model?.name) || undefined;
}

/**
 * A quest's reply message, or null while it has nothing to show. The one mapping both the sync
 * (mapQuests) and the live frames (webLiveReplyMessage) use, so a streaming reply and its settled
 * copy carry the same parts.
 */
export function webReplyOfQuest(questId: string, quest: Json, createdAt: string): ChatMessage | null {
  const reply = replyOf(quest);
  const toolCalls = webToolCallsOf(quest, `${PREFIX}${questId}-t`);
  const media = webMediaOfQuest(quest);
  if (!reply && toolCalls.length === 0 && media.length === 0) return null;
  return webReplyMessage(questId, reply, createdAt, { toolCalls, media, streaming: quest.status === 'running' });
}

/**
 * A live frame's quest as its reply message, merged onto the copy already stored. Streaming frames
 * leave out the tool steps (StatusManager's optimized payload), so their rows normally join at the
 * settled read; a part the stored copy has and a frame lacks is kept, as is a downloaded image.
 */
export function webLiveReplyMessage(
  questId: string,
  quest: Json,
  createdAt: string,
  current: ChatMessage | undefined
): ChatMessage | null {
  const reply = replyOf(quest);
  const frameCalls = webToolCallsOf(quest, `${PREFIX}${questId}-t`);
  const frameMedia = webMediaOfQuest(quest);
  const toolCalls = frameCalls.length > 0 ? frameCalls : (current?.toolCalls ?? []);
  const media = frameMedia.length > 0 ? frameMedia : (current?.web?.media ?? []);
  if (!reply && toolCalls.length === 0 && media.length === 0) return null;
  const message = webReplyMessage(questId, reply, current?.createdAt ?? createdAt, {
    toolCalls,
    media,
    streaming: true,
  });
  const model = recordedModelOf(quest);
  const replyModels = new Map(model ? [[message.id, model]] : []);
  return carryWebParts([message], current ? [current] : undefined, replyModels)[0];
}

/**
 * Keeps what viewing a message already resolved (file names, local copies of images) across a
 * re-read, which replaces every message: without this a re-sync would make every image download
 * again. Matched by message id, then by file id or media key. A reply stored with a model keeps one:
 * the one its quest now records (a web retry reuses the quest id), else the stored one.
 */
export function carryWebParts(
  messages: ChatMessage[],
  previous: readonly ChatMessage[] | undefined,
  replyModels?: ReadonlyMap<string, string>
): ChatMessage[] {
  if (!previous?.length) return messages;
  const before = new Map(previous.map(message => [message.id, message]));
  return messages.map(message => {
    const old = before.get(message.id);
    const web = message.web && old?.web ? mergeWebParts(message.web, old.web) : undefined;
    const model =
      message.role === 'assistant' && !message.model && old?.model
        ? (replyModels?.get(message.id) ?? old.model)
        : undefined;
    if (!web && !model) return message;
    return { ...message, ...(web ? { web } : {}), ...(model ? { model } : {}) };
  });
}

function mergeWebParts(next: ChatWebParts, old: ChatWebParts): ChatWebParts {
  const oldFiles = new Map((old.files ?? []).map(file => [file.id, file]));
  const oldMedia = new Map((old.media ?? []).map(entry => [entry.key, entry]));
  return {
    ...next,
    // `missing` is not carried: a re-read checks a vanished file once more.
    ...(next.files
      ? { files: next.files.map(file => ({ ...withoutMissing(oldFiles.get(file.id)), ...file, id: file.id })) }
      : {}),
    ...(next.media ? { media: next.media.map(entry => ({ ...entry, ...pickMediaUrl(oldMedia.get(entry.key)) })) } : {}),
  };
}

function withoutMissing(file: ChatWebFile | undefined): Partial<ChatWebFile> {
  if (!file) return {};
  const { missing: _missing, ...rest } = file;
  return rest;
}

function pickMediaUrl(entry: ChatWebMedia | undefined): Partial<ChatWebMedia> {
  if (!entry?.mediaUrl) return {};
  return { mediaUrl: entry.mediaUrl, ...(entry.byteLength !== undefined ? { byteLength: entry.byteLength } : {}) };
}
