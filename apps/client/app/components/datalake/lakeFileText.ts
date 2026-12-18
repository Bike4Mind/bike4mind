import { SupportedFabFileMimeTypes } from '@bike4mind/common';

/** Extracted text from PDF, DOCX, HTML or plain text has meaningful single newlines; markdown does not. */
export function isMarkdownSource(file: { mimeType?: string; fileName: string }): boolean {
  const mime = file.mimeType;
  return (
    mime === SupportedFabFileMimeTypes.TXT_MARKDOWN ||
    mime === SupportedFabFileMimeTypes.TXT_MD_LEGACY ||
    mime === 'text/mdx' ||
    /\.mdx?$/i.test(file.fileName)
  );
}

/** A lake's own tag prefix reads as the lake name; any other tag is shown as stored. */
export function lakeChipLabel(tag: string, lake: { name: string; fileTagPrefix?: string }): string {
  const prefix = lake.fileTagPrefix?.replace(/:$/, '');
  if (!lake.name || !prefix) return tag;
  if (tag === prefix) return lake.name;
  return tag.startsWith(`${prefix}:`) ? `${lake.name} / ${tag.slice(prefix.length + 1)}` : tag;
}
