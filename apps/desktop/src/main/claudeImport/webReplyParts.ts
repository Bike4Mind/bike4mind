import { findCitationMarkers } from '@bike4mind/common';
import type { ChatArtifact, ChatToolCall, ChatWebMedia } from '@shared/chat';
import { extractArtifacts } from '../chat/artifacts/extract';
import { capOutput } from '../chat/tools/types';

/**
 * The parts of a web quest beyond its prompt and reply text, read for the Desktop mirror
 * (webSessionMapper). Pure: nothing here fetches; files and media are resolved when viewed
 * (webParts.ts).
 */

type Json = Record<string, unknown>;

/** A bare generated-bucket basename, as the media signer accepts it (generated-media route). */
const GENERATED_KEY = /^[^/\\]{1,256}$/;

const THINK_BLOCK = /<think>[\s\S]*?(?:<\/think>|$)/gi;
/** An `<artifact ...>` tag with no closing tag after it: the reply is still writing it. */
const OPEN_ARTIFACT = /<artifact\b([^>]*)>(?![\s\S]*<\/artifact>)/i;
/** Fenced and inline code: a `[3]` in code is code, not a citation. */
const CODE_SPAN = /```[\s\S]*?(?:```|$)|`[^`\n]*`/g;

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
  m4a: 'audio/mp4',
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
  if (typeof key !== 'string' || !GENERATED_KEY.test(key)) return null;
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
 * The server's tool steps (`promptMeta.functionCalls`) as finished tool rows. A malformed entry
 * (no name) is dropped rather than drawn as a nameless row.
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
      status: call.success === false || error ? 'error' : 'done',
      ...(returnValue ? { preview: capOutput(returnValue) } : {}),
      ...(error ? { error } : {}),
    });
  });
  return rows;
}

/**
 * Removes every `[N]` citation marker outside code, with the space before it. Desktop has no
 * citation chip yet, so a marker is never resolved to a source; stripping keeps a literal `[3]`
 * from reading as broken output. A bracketed number that is a link's text (`[3](url)`) stays.
 */
export function stripCitationMarkers(text: string): string {
  let result = '';
  let last = 0;
  for (const code of text.matchAll(CODE_SPAN)) {
    result += stripInProse(text.slice(last, code.index));
    result += code[0];
    last = code.index + code[0].length;
  }
  return result + stripInProse(text.slice(last));
}

function stripInProse(prose: string): string {
  let result = '';
  let last = 0;
  for (const marker of findCitationMarkers(prose)) {
    const end = marker.start + marker.text.length;
    if (prose[end] === '(' || prose[end] === ':') continue;
    let start = marker.start;
    while (start > last && (prose[start - 1] === ' ' || prose[start - 1] === '\t')) start--;
    result += prose.slice(last, start);
    last = end;
  }
  return result + prose.slice(last);
}

/** The attribute `name` of an open artifact tag, as the shared parser reads quoted attributes. */
function attributeOf(attributes: string, name: string): string | undefined {
  const match = new RegExp(`\\b${name}=(?:"([^"]*)"|'([^']*)')`).exec(attributes);
  return match?.[1] ?? match?.[2];
}

/**
 * A web reply's text as the thread shows it: reasoning removed, finished artifacts pulled out into
 * cards, an artifact still being written cut off into a `writing` card, and citation markers
 * stripped. Artifact ids are derived from the quest so a re-sync keeps them stable.
 */
export function presentWebReply(questId: string, reply: string): { content: string; artifacts: ChatArtifact[] } {
  const withoutThinking = reply.replace(THINK_BLOCK, '');
  const extracted = extractArtifacts(withoutThinking);
  let content = extracted.content;
  const artifacts: ChatArtifact[] = extracted.artifacts.map((artifact, index) => ({
    ...artifact,
    id: `${questId}-a${index}`,
  }));
  const open = OPEN_ARTIFACT.exec(content);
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
  return { content: stripCitationMarkers(content).trim(), artifacts };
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
