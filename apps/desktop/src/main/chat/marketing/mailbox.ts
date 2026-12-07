import { z } from 'zod';
import { PRODUCT_LOGIN_CODE_LENGTH_MAX, PRODUCT_LOGIN_CODE_LENGTH_MIN } from '@bike4mind/common';
import { isLocalUrl } from '@shared/browserUrl';

/** One mailbox request may not take longer than this, in ms. */
export const MAILBOX_REQUEST_TIMEOUT_MS = 5000;
/** Largest response body read from the mailbox, in bytes. */
export const MAILBOX_MAX_RESPONSE_BYTES = 1024 * 1024;
const SEARCH_LIMIT = 20;
const MESSAGE_ID = /^[A-Za-z0-9_-]{1,100}$/;

export interface MailboxMessage {
  id: string;
  /** The start of the message's text as the mailbox lists it; may be empty. */
  snippet: string;
}

/**
 * Read-only view of a local mail catcher. Nothing here deletes or changes a message, not even its
 * read state: the mailbox is the developer's. Errors never carry the address searched for.
 */
export interface MailboxClient {
  /** The messages addressed to exactly `email`, newest first. */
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
      To: z.array(addressSchema).nullable().optional(),
      Snippet: z.string().optional(),
    })
  ),
});

function assertLocalHttpUrl(value: string): URL {
  const url = new URL(value);
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !isLocalUrl(url.href)) {
    throw new Error(`Refused: the mailbox at ${url.origin} is not a local http(s) url.`);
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

function stripHtml(html: string): string {
  return removeBlocks(removeBlocks(html, 'style'), 'script')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#(\d+);/g, (_match, code: string) => String.fromCharCode(Number(code)));
}

// indexOf rather than a lazy regex, so a body full of unclosed openers stays linear.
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

/**
 * A client for Mailpit's HTTP API. Only search and raw source are read: Mailpit's message and
 * /view endpoints mark a message as read, which would change the developer's mailbox.
 */
export function createMailpitClient(baseUrl: string, options: MailpitClientOptions = {}): MailboxClient {
  const fetchImpl = options.fetchImpl ?? fetch;
  const base = assertLocalHttpUrl(baseUrl);

  const request = async (path: string, signal: AbortSignal): Promise<Response> => {
    const url = assertLocalHttpUrl(new URL(path, base).href);
    if (url.origin !== base.origin) throw new Error('Refused: the mailbox request left the mailbox origin.');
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

  const fetchText = async (path: string, signal: AbortSignal): Promise<string | null> => {
    const response = await request(path, signal);
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`The local mailbox answered HTTP ${response.status}.`);
    return readCapped(response);
  };

  return {
    async messagesTo(email, signal) {
      const query = encodeURIComponent(`to:"${email.replace(/"/g, '')}"`);
      const text = await fetchText(`/api/v1/search?query=${query}&limit=${SEARCH_LIMIT}`, signal);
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
      // Search matches loosely; only an exact recipient counts.
      return parsed.data.messages
        .filter(message => (message.To ?? []).some(to => to.Address.toLowerCase() === wanted))
        .map(message => ({ id: message.ID, snippet: message.Snippet ?? '' }));
    },

    async readText(id, signal) {
      if (!MESSAGE_ID.test(id)) throw new Error('The local mailbox returned an invalid message id.');
      const raw = await fetchText(`/api/v1/message/${id}/raw`, signal);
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
  return [{ html, text: html ? stripHtml(decoded) : decoded }];
}

/** The readable text of a raw RFC 822 message: its text/plain part, else its text/html part stripped. */
export function readableText(raw: string): string {
  const parts = textParts(raw, 0);
  return (parts.find(part => !part.html) ?? parts[0])?.text ?? '';
}

/** The first standalone run of exactly `length` digits in `text`, or null. */
export function extractCode(text: string, length: number): string | null {
  if (!Number.isInteger(length) || length < PRODUCT_LOGIN_CODE_LENGTH_MIN || length > PRODUCT_LOGIN_CODE_LENGTH_MAX) {
    throw new Error(
      `Code length must be an integer from ${PRODUCT_LOGIN_CODE_LENGTH_MIN} to ${PRODUCT_LOGIN_CODE_LENGTH_MAX}.`
    );
  }
  return new RegExp(`\\b\\d{${length}}\\b`).exec(text)?.[0] ?? null;
}
