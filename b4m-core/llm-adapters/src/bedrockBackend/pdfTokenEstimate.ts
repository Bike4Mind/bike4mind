/**
 * Anthropic bills a PDF page as extracted text (1.5K-3K tokens) plus a page image. Kept at the low
 * end of that sum: Bedrock still rejects a real overflow, while a high figure drops a PDF that fits.
 */
const PDF_PAGE_TOKEN_ESTIMATE = 3_000;

/** Used when page objects sit in compressed object streams (or the file is encrypted). */
const PDF_BYTES_PER_PAGE_FALLBACK = 100_000;

// `/Type /Page`, but not the `/Type /Pages` tree nodes.
const PDF_PAGE_OBJECT = /\/Type\s*\/Page(?![A-Za-z])/g;

type PdfBlock = { type: 'document'; source: { type: 'base64'; media_type: 'application/pdf'; data: string } };

export function isPdfBlock(value: unknown): value is PdfBlock {
  if (typeof value !== 'object' || value === null || !('type' in value) || value.type !== 'document') return false;
  if (!('source' in value) || typeof value.source !== 'object' || value.source === null) return false;
  const source = value.source as Record<string, unknown>;
  return source.type === 'base64' && source.media_type === 'application/pdf' && typeof source.data === 'string';
}

/** The defaults suit a context-window check; a caller sizing a credit hold passes higher figures. */
export function estimatePdfTokens(
  base64: string,
  { tokensPerPage = PDF_PAGE_TOKEN_ESTIMATE, bytesPerPageFallback = PDF_BYTES_PER_PAGE_FALLBACK } = {}
): number {
  const bytes = Buffer.from(base64, 'base64');
  const visiblePages = bytes.toString('latin1').match(PDF_PAGE_OBJECT)?.length ?? 0;
  const pages = visiblePages || Math.max(1, Math.ceil(bytes.length / bytesPerPageFallback));
  return pages * tokensPerPage;
}
