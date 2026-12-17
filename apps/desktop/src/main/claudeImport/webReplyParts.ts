import type { ChatArtifact, ChatToolCall, ChatWebMedia } from '@shared/chat';
import { CODE_SPAN } from '@shared/webCitations';
import { extractArtifacts } from '../chat/artifacts/extract';
import { capOutput } from '../chat/tools/types';

/**
 * The parts of a web quest beyond its prompt and reply text, read for the Desktop mirror
 * (webSessionMapper). Pure: nothing here fetches; files and media are resolved when viewed
 * (webParts.ts).
 */

type Json = Record<string, unknown>;

/**
 * A bare generated-bucket basename, as the media signer accepts it (generated-media route), and
 * not a dot segment. Shared with the IPC guard that lets the renderer open one (claudeImport/index).
 */
const GENERATED_KEY = /^[^/\\]{1,256}$/;
/** A control character, which no stored key carries; checked by code point to keep it out of a regex. */
const hasControl = (value: string): boolean => [...value].some(char => char.charCodeAt(0) < 0x20);

export function isGeneratedKey(value: unknown): value is string {
  return (
    typeof value === 'string' && GENERATED_KEY.test(value) && !hasControl(value) && value !== '.' && value !== '..'
  );
}

const THINK_BLOCK = /<think>[\s\S]*?<\/think>/gi;
/** A reasoning block the reply is still writing: everything after its open tag. */
const OPEN_THINK = /<think>(?![\s\S]*<\/think>)[\s\S]*$/i;
/** An `<artifact ...>` tag with no closing tag after it: the reply is still writing it. */
const OPEN_ARTIFACT = /<artifact\b([^>]*)>(?![\s\S]*<\/artifact>)/gi;

const IMAGE_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
};
const AUDIO_TYPES: Record<string, string> = {
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
};
const FILE_TYPES: Record<string, string> = {
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  csv: 'text/csv',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pdf: 'application/pdf',
  mp4: 'video/mp4',
  webm: 'video/webm',
};

function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

/** A generated key as a media reference; null for anything the signer would refuse. */
export function webMediaOf(key: unknown): ChatWebMedia | null {
  if (!isGeneratedKey(key)) return null;
  const extension = extensionOf(key);
  if (IMAGE_TYPES[extension]) return { key, kind: 'image', mimeType: IMAGE_TYPES[extension] };
  if (AUDIO_TYPES[extension]) return { key, kind: 'audio', mimeType: AUDIO_TYPES[extension] };
  return { key, kind: 'file', mimeType: FILE_TYPES[extension] ?? 'application/octet-stream' };
}

/** The quest's generated images, then its videos, de-duplicated by key. */
export function webMediaOfQuest(quest: Json): ChatWebMedia[] {
  const keys = [quest.images, quest.videos].flatMap(list => (Array.isArray(list) ? list : []));
  const seen = new Set<string>();
  const media: ChatWebMedia[] = [];
  for (const key of keys) {
    const entry = webMediaOf(key);
    if (!entry || seen.has(entry.key)) continue;
    seen.add(entry.key);
    media.push(entry);
  }
  return media;
}

/** The ids of the files attached to the quest's prompt. */
export function webFileIdsOf(quest: Json): string[] {
  const ids = Array.isArray(quest.fabFileIds) ? quest.fabFileIds : [];
  return [...new Set(ids.filter((id): id is string => typeof id === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(id)))];
}

/**
 * The server's tool steps (`promptMeta.functionCalls`) as tool rows: finished ones, or a running
 * one when a streaming frame marks it so. A malformed entry (no name) is dropped rather than drawn
 * as a nameless row.
 */
export function webToolCallsOf(quest: Json, idPrefix: string): ChatToolCall[] {
  const meta = quest.promptMeta;
  const calls = meta && typeof meta === 'object' ? (meta as Json).functionCalls : undefined;
  if (!Array.isArray(calls)) return [];
  const rows: ChatToolCall[] = [];
  calls.forEach((entry: unknown, index) => {
    if (!entry || typeof entry !== 'object') return;
    const call = entry as Json;
    const name = str(call.name)?.trim();
    if (!name) return;
    const error = str(call.error)?.trim();
    const parameters = call.parameters;
    const returnValue = str(call.returnValue);
    rows.push({
      id: `${idPrefix}${index}`,
      name,
      input: parameters && typeof parameters === 'object' && !Array.isArray(parameters) ? (parameters as Json) : {},
      status: call.status === 'running' ? 'running' : call.success === false || error ? 'error' : 'done',
      ...(returnValue ? { preview: capOutput(returnValue) } : {}),
      ...(error ? { error } : {}),
    });
  });
  return rows;
}

/** The attribute `name` of an open artifact tag, as the shared parser reads quoted attributes. */
function attributeOf(attributes: string, name: string): string | undefined {
  const match = new RegExp(`\\b${name}=(?:"([^"]*)"|'([^']*)')`).exec(attributes);
  return match?.[1] ?? match?.[2];
}

/** Where an unclosed artifact tag starts outside code, or -1: one quoted in a code span is prose. */
function openArtifactOutsideCode(text: string): RegExpExecArray | null {
  const code = [...text.matchAll(CODE_SPAN)].map(span => [span.index, span.index + span[0].length]);
  for (const match of text.matchAll(OPEN_ARTIFACT)) {
    if (!code.some(([start, end]) => match.index >= start && match.index < end)) return match;
  }
  return null;
}

/**
 * A web reply's text as stored and shown: reasoning removed, finished artifacts pulled out into
 * cards and, while `streaming`, an artifact still being written cut off into a `writing` card. A
 * settled reply never cuts: an unclosed tag there is prose or a reply cut short, and stays as text.
 * Artifact ids are derived from the quest so a re-sync keeps them stable. Citation markers are left
 * in; the thread strips them when it draws the reply (shared/webCitations.ts).
 */
export function presentWebReply(
  questId: string,
  reply: string,
  streaming = false
): { content: string; artifacts: ChatArtifact[] } {
  const closedThinking = reply.replace(THINK_BLOCK, '');
  const withoutThinking = streaming ? closedThinking.replace(OPEN_THINK, '') : closedThinking;
  const extracted = extractArtifacts(withoutThinking);
  let content = extracted.content;
  const artifacts: ChatArtifact[] = extracted.artifacts.map((artifact, index) => ({
    ...artifact,
    id: `${questId}-a${index}`,
  }));
  const open = streaming ? openArtifactOutsideCode(content) : null;
  if (open) {
    const type = attributeOf(open[1], 'type') ?? '';
    const identifier = attributeOf(open[1], 'identifier');
    artifacts.push({
      id: `${questId}-a${artifacts.length}`,
      ...(identifier ? { identifier } : {}),
      type: artifactTypeOf(type),
      mimeType: type,
      title: attributeOf(open[1], 'title') ?? 'Artifact',
      content: '',
      writing: true,
    });
    content = content.slice(0, open.index);
  }
  return { content: content.trim(), artifacts };
}

/** The card's type chip for a tag the parser has not seen close yet: `text/html` reads as html. */
function artifactTypeOf(mimeType: string): string {
  const lower = mimeType.toLowerCase();
  if (lower.includes('html')) return 'html';
  if (lower.includes('svg')) return 'svg';
  if (lower.includes('mermaid')) return 'mermaid';
  if (lower.includes('react')) return 'react';
  if (lower.includes('recharts')) return 'recharts';
  return lower.split('/').at(-1) || 'code';
}
