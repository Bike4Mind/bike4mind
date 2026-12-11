import { z } from 'zod';
import { isLocalMailboxUrl, PRODUCT_LOGIN_CODE_LENGTH_MAX, PRODUCT_LOGIN_CODE_LENGTH_MIN } from '@bike4mind/common';

/** One mailbox request may not take longer than this, in ms. */
export const MAILBOX_REQUEST_TIMEOUT_MS = 5000;
/** Largest response body read from the mailbox, in bytes. */
export const MAILBOX_MAX_RESPONSE_BYTES = 1024 * 1024;
/** Longest text, in characters, that is stripped of markup or searched for a code. */
export const MAILBOX_MAX_TEXT_CHARS = 64 * 1024;
const SEARCH_LIMIT = 50;
const MESSAGE_ID = /^[A-Za-z0-9_-]{1,100}$/;

export interface MailboxMessage {
  id: string;
  /** When the mailbox received it, in ms since the epoch. */
  created: number;
  /** The start of the message's text as the mailbox lists it; may be empty. */
  snippet: string;
}

/**
 * Read-only view of a local mail catcher. Nothing here deletes or changes a message, not even its
 * read state: the mailbox is the developer's. Errors never carry the address searched for.
 */
export interface MailboxClient {
  /** The newest messages addressed to exactly `email`, newest first. */
  messagesTo(email: string, signal: AbortSignal): Promise<MailboxMessage[]>;
  /** The message's readable text: its text part, else its HTML part without markup. */
  readText(id: string, signal: AbortSignal): Promise<string>;
}

export interface MailpitClientOptions {
  fetchImpl?: typeof fetch;
}

const addressSchema = z.object({ Address: z.string() });
const messageListSchema = z.object({
  messages: z.array(
    z.object({
      ID: z.string(),
      Created: z.string(),
      To: z.array(addressSchema).nullable().optional(),
      Snippet: z.string().optional(),
    })
  ),
});

function assertLocalMailboxUrl(url: URL): URL {
  if (!isLocalMailboxUrl(url.href)) {
    throw new Error(`Refused: the mailbox at ${url.origin} is not an http(s) url on localhost.`);
  }
  return url;
}

async function readCapped(response: Response): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAILBOX_MAX_RESPONSE_BYTES) {
      await reader.cancel();
      throw new Error(`The local mailbox answered with more than ${MAILBOX_MAX_RESPONSE_BYTES} bytes.`);
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

// Every scan here is indexOf from a moving cursor and stops at the first missing closer, so a body
// full of unclosed "<" stays linear; a /<[^>]*>/ regex is quadratic on such input.
function removeTags(html: string): string {
  let result = '';
  let cursor = 0;
  for (;;) {
    const start = html.indexOf('<', cursor);
    if (start === -1) return result + html.slice(cursor);
    result += `${html.slice(cursor, start)} `;
    const end = html.indexOf('>', start);
    if (end === -1) return result;
    cursor = end + 1;
  }
}

function removeBlocks(html: string, tag: string): string {
  const lower = html.toLowerCase();
  const open = `<${tag}`;
  const close = `</${tag}>`;
  let result = '';
  let cursor = 0;
  for (;;) {
    const start = lower.indexOf(open, cursor);
    if (start === -1) return result + html.slice(cursor);
    result += html.slice(cursor, start);
    const end = lower.indexOf(close, start);
    if (end === -1) return result;
    cursor = end + close.length;
  }
}

export function stripHtml(html: string): string {
  return removeTags(removeBlocks(removeBlocks(html.slice(0, MAILBOX_MAX_TEXT_CHARS), 'style'), 'script'))
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#(\d{1,7});/g, (_match, code: string) => String.fromCodePoint(Math.min(Number(code), 0x10ffff)));
}

/** `path` (relative, no leading "/") under the mailbox's base path; refused if it would leave it. */
function mailboxUrl(base: URL, path: string): URL {
  const basePath = base.pathname.endsWith('/') ? base.pathname : `${base.pathname}/`;
  const url = assertLocalMailboxUrl(new URL(`${basePath}${path}`, base.origin));
  if (url.origin !== base.origin || !url.pathname.startsWith(basePath)) {
    throw new Error('Refused: the mailbox request left the mailbox base url.');
  }
  return url;
}

/**
 * A client for Mailpit's HTTP API, honouring a webroot in the url's path. Only search and raw
 * source are read: Mailpit's message and /view endpoints mark a message as read.
 */
export function createMailpitClient(baseUrl: string, options: MailpitClientOptions = {}): MailboxClient {
  const fetchImpl = options.fetchImpl ?? fetch;
  const base = assertLocalMailboxUrl(new URL(baseUrl));

  const request = async (url: URL, signal: AbortSignal): Promise<Response> => {
    signal.throwIfAborted();
    try {
      return await fetchImpl(url.href, {
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(MAILBOX_REQUEST_TIMEOUT_MS)]),
      });
    } catch (error) {
      signal.throwIfAborted();
      // The original message may echo the url, whose query holds the address.
      const timedOut = error instanceof Error && error.name === 'TimeoutError';
      throw new Error(
        timedOut
          ? `The local mailbox at ${base.origin} did not answer within ${MAILBOX_REQUEST_TIMEOUT_MS / 1000} s.`
          : `Could not reach the local mailbox at ${base.origin}.`
      );
    }
  };

  const fetchText = async (url: URL, signal: AbortSignal): Promise<string | null> => {
    const response = await request(url, signal);
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`The local mailbox answered HTTP ${response.status}.`);
    return readCapped(response);
  };

  return {
    async messagesTo(email, signal) {
      const url = mailboxUrl(base, 'api/v1/search');
      // Mailpit's to: matches To headers only, as a substring; Bcc deliveries are never seen.
      url.searchParams.set('query', `to:"${email.replace(/"/g, '')}"`);
      url.searchParams.set('limit', String(SEARCH_LIMIT));
      const text = await fetchText(url, signal);
      if (text === null) throw new Error('The local mailbox has no Mailpit search API.');
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        throw new Error('The local mailbox answered with something other than JSON.');
      }
      const parsed = messageListSchema.safeParse(json);
      if (!parsed.success) throw new Error('The local mailbox answered in an unexpected shape.');
      const wanted = email.toLowerCase();
      return parsed.data.messages
        .filter(message => (message.To ?? []).some(to => to.Address.toLowerCase() === wanted))
        .map(message => ({ id: message.ID, created: Date.parse(message.Created), snippet: message.Snippet ?? '' }))
        .filter(message => Number.isFinite(message.created));
    },

    async readText(id, signal) {
      if (!MESSAGE_ID.test(id)) throw new Error('The local mailbox returned an invalid message id.');
      const raw = await fetchText(mailboxUrl(base, `api/v1/message/${id}/raw`), signal);
      return raw === null ? '' : readableText(raw);
    },
  };
}

interface TextPart {
  html: boolean;
  text: string;
}

const MAX_MIME_DEPTH = 4;

function splitHeaders(part: string): { headers: string; body: string } {
  const match = /\r?\n\r?\n/.exec(part);
  if (!match) return { headers: part, body: '' };
  return {
    headers: part.slice(0, match.index).replace(/\r?\n[ \t]+/g, ' '),
    body: part.slice(match.index + match[0].length),
  };
}

function headerValue(headers: string, name: string): string {
  const line = headers.split(/\r?\n/).find(entry => entry.toLowerCase().startsWith(`${name}:`));
  return line ? line.slice(name.length + 1).trim() : '';
}

function decodeBody(body: string, encoding: string): string {
  if (encoding === 'base64') return Buffer.from(body.replace(/\s+/g, ''), 'base64').toString('utf8');
  if (encoding === 'quoted-printable') {
    return body
      .replace(/=\r?\n/g, '')
      .replace(/=([0-9A-Fa-f]{2})/g, (_match, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  }
  return body;
}

function textParts(raw: string, depth: number): TextPart[] {
  const { headers, body } = splitHeaders(raw);
  const contentType = headerValue(headers, 'content-type').toLowerCase() || 'text/plain';
  if (contentType.startsWith('multipart/')) {
    const boundary = /boundary="?([^";\s]+)"?/i.exec(headerValue(headers, 'content-type'))?.[1];
    if (!boundary || depth >= MAX_MIME_DEPTH) return [];
    return body
      .split(`--${boundary}`)
      .slice(1)
      .filter(part => !part.startsWith('--'))
      .flatMap(part => textParts(part.replace(/^\r?\n/, ''), depth + 1));
  }
  const html = contentType.startsWith('text/html');
  if (!html && !contentType.startsWith('text/plain')) return [];
  const decoded = decodeBody(body, headerValue(headers, 'content-transfer-encoding').toLowerCase());
  return [{ html, text: html ? stripHtml(decoded) : decoded.slice(0, MAILBOX_MAX_TEXT_CHARS) }];
}

/** The readable text of a raw RFC 822 message: its text/plain part, else its text/html part stripped. */
export function readableText(raw: string): string {
  const parts = textParts(raw, 0);
  return (parts.find(part => !part.html) ?? parts[0])?.text ?? '';
}

/** How far, in characters, a code may sit from a word like "code" and still count as next to it. */
const KEYWORD_WINDOW_CHARS = 80;
const MAX_MATCHES = 100;
const CODE_KEYWORD = /code|otp|one[- ]time|verification|passcode|\bpin\b/gi;

export type CodeExtraction =
  { kind: 'code'; code: string; nearKeyword: boolean } | { kind: 'none' } | { kind: 'ambiguous' };

/**
 * Exactly `length` digits, or two halves split by one space or hyphen, standing alone: not inside a
 * word and not part of a decimal or a longer hyphenated number. Fixed-width parts only, so no backtracking.
 */
function codePattern(length: number): RegExp {
  const head = Math.floor(length / 2);
  const tail = length - head;
  return new RegExp(`(?<!\\w|\\d[.,-])(?:\\d{${length}}|\\d{${head}}[ -]\\d{${tail}})(?!\\w|[.,-]\\d)`, 'g');
}

function matchPositions(text: string, pattern: RegExp): Array<{ index: number; end: number; value: string }> {
  const found: Array<{ index: number; end: number; value: string }> = [];
  for (const match of text.matchAll(pattern)) {
    found.push({ index: match.index, end: match.index + match[0].length, value: match[0] });
    if (found.length >= MAX_MATCHES) break;
  }
  return found;
}

/**
 * The sign-in code in `text`: the candidate nearest a word like "code", within a short window,
 * else the only distinct candidate. More than one candidate and none near such a word is ambiguous.
 */
export function extractCode(text: string, length: number): CodeExtraction {
  if (!Number.isInteger(length) || length < PRODUCT_LOGIN_CODE_LENGTH_MIN || length > PRODUCT_LOGIN_CODE_LENGTH_MAX) {
    throw new Error(
      `Code length must be an integer from ${PRODUCT_LOGIN_CODE_LENGTH_MIN} to ${PRODUCT_LOGIN_CODE_LENGTH_MAX}.`
    );
  }
  const bounded = text.slice(0, MAILBOX_MAX_TEXT_CHARS);
  const candidates = matchPositions(bounded, codePattern(length)).map(match => ({
    ...match,
    value: match.value.replace(/[ -]/, ''),
  }));
  if (candidates.length === 0) return { kind: 'none' };
  const keywords = matchPositions(bounded, CODE_KEYWORD);
  let near: (typeof candidates)[number] | undefined;
  let nearestGap = KEYWORD_WINDOW_CHARS + 1;
  for (const candidate of candidates) {
    for (const keyword of keywords) {
      const gap = Math.max(candidate.index - keyword.end, keyword.index - candidate.end, 0);
      if (gap < nearestGap) {
        nearestGap = gap;
        near = candidate;
      }
    }
  }
  if (near) return { kind: 'code', code: near.value, nearKeyword: true };
  const distinct = new Set(candidates.map(candidate => candidate.value));
  if (distinct.size > 1) return { kind: 'ambiguous' };
  return { kind: 'code', code: candidates[0]?.value ?? '', nearKeyword: false };
}
