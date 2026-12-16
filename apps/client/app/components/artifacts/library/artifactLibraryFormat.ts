import type { ArtifactType } from '@bike4mind/common';
import { artifactFileName } from '@client/app/utils/artifactFileName';
import { downloadData } from '@client/app/utils/download';

/** The Type chip's word. Types the library does not name (quest, chess, ...) fall back to `Code`. */
const TYPE_LABEL: Partial<Record<ArtifactType, string>> = {
  html: 'HTML',
  react: 'React',
  svg: 'SVG',
  mermaid: 'Mermaid',
  recharts: 'Chart',
  python: 'Python',
  code: 'Code',
};

/** Live pages that are not artifacts: published chat replies and files (ArtifactListPageRow.type). */
const PAGE_TYPE_LABEL: Record<string, string> = { reply: 'Reply', file: 'File' };

export function getArtifactTypeLabel(type: string): string {
  if (Object.hasOwn(PAGE_TYPE_LABEL, type)) return PAGE_TYPE_LABEL[type];
  return TYPE_LABEL[type as ArtifactType] ?? 'Code';
}

/** The download's extension, also shown as the menu item's secondary text. */
const TYPE_EXTENSION: Partial<Record<ArtifactType, string>> = {
  html: 'html',
  react: 'jsx',
  svg: 'svg',
  mermaid: 'mmd',
  recharts: 'json',
  python: 'py',
};

export function getArtifactFileExtension(type: string): string {
  return TYPE_EXTENSION[type as ArtifactType] ?? 'txt';
}

const TYPE_MIME: Partial<Record<ArtifactType, string>> = {
  html: 'text/html',
  svg: 'image/svg+xml',
  recharts: 'application/json',
};

/** Save `content` as a file named after the artifact. */
export function downloadArtifactFile({ title, type, content }: { title?: string; type: string; content: string }) {
  downloadData(
    content,
    artifactFileName(title, getArtifactFileExtension(type), 'artifact'),
    TYPE_MIME[type as ArtifactType] ?? 'text/plain'
  );
}

/** `Dec 11` this year, `Dec 5, 2025` otherwise. */
export function formatArtifactDate(value: Date | string, now: Date = new Date()): string {
  const date = new Date(value);
  const sameYear = date.getFullYear() === now.getFullYear();
  return date.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    ...(sameYear ? {} : { year: 'numeric' }),
  });
}
