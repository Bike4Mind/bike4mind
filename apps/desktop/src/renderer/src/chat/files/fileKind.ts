import type { AccountFile } from '@shared/accountFiles';

export type FileKind = 'PDF' | 'Image' | 'Text' | 'Spreadsheet' | 'Document' | 'Audio' | 'Video' | 'File';

const extensionOf = (name: string) => {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
};

export function fileKind(file: Pick<AccountFile, 'name' | 'mimeType'>): FileKind {
  const mime = file.mimeType.toLowerCase();
  const ext = extensionOf(file.name);
  if (mime === 'application/pdf' || ext === 'pdf') return 'PDF';
  if (mime.startsWith('image/')) return 'Image';
  if (mime.startsWith('audio/')) return 'Audio';
  if (mime.startsWith('video/')) return 'Video';
  if (
    mime.includes('spreadsheet') ||
    mime.includes('excel') ||
    mime === 'text/csv' ||
    ['xlsx', 'xls', 'csv'].includes(ext)
  ) {
    return 'Spreadsheet';
  }
  if (
    mime.includes('wordprocessing') ||
    mime.includes('msword') ||
    mime.includes('presentation') ||
    ['docx', 'doc', 'pptx'].includes(ext)
  ) {
    return 'Document';
  }
  if (mime.startsWith('text/') || ['txt', 'md'].includes(ext)) return 'Text';
  return 'File';
}

/** The short mark drawn in a row's well when there is no thumbnail. */
export function typeMark(file: Pick<AccountFile, 'name' | 'mimeType'>): string {
  const kind = fileKind(file);
  if (kind === 'PDF') return 'PDF';
  if (kind === 'Spreadsheet') return extensionOf(file.name) === 'csv' ? 'CSV' : 'XLS';
  if (kind === 'Document') return 'DOC';
  if (kind === 'Text') return 'TXT';
  return extensionOf(file.name).slice(0, 4).toUpperCase() || 'FILE';
}

/** Whether main will hand the file to the system app (FilesService keeps the same allowlist). */
export const canOpenKind = (kind: FileKind) => kind !== 'File';

/** The safety-scan caption that replaces a row's meta line, or null for a clean file. */
export function safetyCaption(file: Pick<AccountFile, 'moderation'>): string | null {
  switch (file.moderation) {
    case 'clean':
      return null;
    case 'pending':
    case 'scanning':
      return 'Still being checked';
    case 'blocked':
      return 'Blocked by the safety scan';
    default:
      return "Can't be opened here";
  }
}
