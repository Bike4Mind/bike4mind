export type EmailImageMime = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';

export const EMAIL_IMAGE_MIME_TYPES: readonly EmailImageMime[] = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

export const isEmailImageMime = (value: string): value is EmailImageMime =>
  (EMAIL_IMAGE_MIME_TYPES as readonly string[]).includes(value);

const startsWithBytes = (buf: Buffer, bytes: number[], offset = 0): boolean =>
  buf.length >= offset + bytes.length && bytes.every((b, i) => buf[offset + i] === b);

const ascii = (text: string): number[] => [...text].map(c => c.charCodeAt(0));

/**
 * Identifies an email-safe raster image from its leading bytes. Returns null for anything else
 * (SVG, HTML, text renamed .png, truncated headers), so the stored type never comes from the client.
 */
export function detectEmailImageType(buf: Buffer): { mime: EmailImageMime; ext: string } | null {
  if (startsWithBytes(buf, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return { mime: 'image/png', ext: 'png' };
  if (startsWithBytes(buf, [0xff, 0xd8, 0xff])) return { mime: 'image/jpeg', ext: 'jpg' };
  if (startsWithBytes(buf, ascii('GIF87a')) || startsWithBytes(buf, ascii('GIF89a'))) {
    return { mime: 'image/gif', ext: 'gif' };
  }
  if (startsWithBytes(buf, ascii('RIFF')) && startsWithBytes(buf, ascii('WEBP'), 8)) {
    return { mime: 'image/webp', ext: 'webp' };
  }
  return null;
}
