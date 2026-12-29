import { inflateSync } from 'node:zlib';

/**
 * Anthropic bills a PDF page as extracted text (1.5K-3K tokens) plus a page image. Kept at the low
 * end of that sum: Bedrock still rejects a real overflow, while a high figure drops a PDF that fits.
 */
const PDF_PAGE_TOKEN_ESTIMATE = 3_000;

/** Used when no page object is readable, such as in an encrypted file. */
const PDF_BYTES_PER_PAGE_FALLBACK = 100_000;

// `/Type /Page`, but not the `/Type /Pages` tree nodes.
const PDF_PAGE_OBJECT = /\/Type\s*\/Page(?![A-Za-z])/g;

// PDF 1.5+ can keep page objects inside compressed object streams.
const OBJECT_STREAM = /\/ObjStm[\s\S]{0,300}?stream\r?\n/g;

/** Per PDF, so a small file cannot expand without limit. */
const MAX_INFLATED_BYTES = 20_000_000;
const MAX_OBJECT_STREAMS = 2_000;

type PdfBlock = { type: 'document'; source: { type: 'base64'; media_type: 'application/pdf'; data: string } };

export function isPdfBlock(value: unknown): value is PdfBlock {
  if (typeof value !== 'object' || value === null || !('type' in value) || value.type !== 'document') return false;
  if (!('source' in value) || typeof value.source !== 'object' || value.source === null) return false;
  const source = value.source as Record<string, unknown>;
  return source.type === 'base64' && source.media_type === 'application/pdf' && typeof source.data === 'string';
}

const countPages = (text: string): number => text.match(PDF_PAGE_OBJECT)?.length ?? 0;

function countCompressedPages(bytes: Buffer, text: string): number {
  let pages = 0;
  let budget = MAX_INFLATED_BYTES;
  let opened = 0;
  for (const match of text.matchAll(OBJECT_STREAM)) {
    try {
      const stream = inflateSync(bytes.subarray(match.index + match[0].length), { maxOutputLength: budget });
      pages += countPages(stream.toString('latin1'));
      budget -= stream.length;
    } catch (err) {
      // Any other error is an unreadable stream (encrypted, or another filter): skip it.
      if ((err as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') break;
    }
    if (budget <= 0 || ++opened >= MAX_OBJECT_STREAMS) break;
  }
  return pages;
}

/** The defaults suit a context-window check; a caller sizing a credit hold passes higher figures. */
export function estimatePdfTokens(
  base64: string,
  { tokensPerPage = PDF_PAGE_TOKEN_ESTIMATE, bytesPerPageFallback = PDF_BYTES_PER_PAGE_FALLBACK } = {}
): number {
  const bytes = Buffer.from(base64, 'base64');
  const text = bytes.toString('latin1');
  // The larger count, not the sum: an incrementally saved file holds the same page in both places.
  const readablePages = Math.max(countPages(text), countCompressedPages(bytes, text));
  const pages = readablePages || Math.max(1, Math.ceil(bytes.length / bytesPerPageFallback));
  return pages * tokensPerPage;
}
