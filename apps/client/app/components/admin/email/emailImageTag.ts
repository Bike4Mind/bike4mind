/** Max width of an inserted email image: the usual email body width. */
export const EMAIL_IMAGE_MAX_INSERT_WIDTH = 600;

/** Display width for an inserted image: its natural width, capped so a wide (or 2x) image fits the body. */
export function emailImageInsertWidth(natural: number): number {
  return Math.min(natural, EMAIL_IMAGE_MAX_INSERT_WIDTH);
}

export function escapeHtmlAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function emailImageTag(url: string, options: { alt?: string; width?: number } = {}): string {
  const width = options.width ? ` width="${emailImageInsertWidth(options.width)}"` : '';
  return `<img src="${escapeHtmlAttr(url)}" alt="${escapeHtmlAttr(options.alt ?? '')}"${width} style="display:block;max-width:100%;height:auto;border:0;" />`;
}
