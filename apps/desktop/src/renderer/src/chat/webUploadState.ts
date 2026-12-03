import type { ChatStreamEvent, WebUploadProgress } from '@shared/chat';

/** Per attachment id, where a synced send's files stand on their way to the web chat. */
export type WebUploads = Readonly<Record<string, WebUploadProgress>>;

export const NO_WEB_UPLOADS: WebUploads = {};

export const WEB_UPLOAD_NOTICE_KEY = 'b4m.webUploadNotice.seen';

export const WEB_UPLOAD_NOTICE = 'Files you send here are uploaded to your Bike4Mind web files.';

export function applyWebUploadEvent(current: WebUploads, event: ChatStreamEvent): WebUploads {
  if (event.type !== 'web-upload' || current[event.attachmentId] === event.state) return current;
  return { ...current, [event.attachmentId]: event.state };
}

/** The one-time note: a synced chat, files in the box, and the user has not sent files to one before. */
export function showWebUploadNotice(linked: boolean, attachmentCount: number, seen: boolean): boolean {
  return linked && attachmentCount > 0 && !seen;
}

export function uploadChipLabel(state: WebUploadProgress): string {
  switch (state) {
    case 'uploading':
      return 'Uploading...';
    case 'scanning':
      return 'Checking...';
    case 'sent':
      return 'Sent';
    case 'failed':
      return 'Not uploaded';
  }
}

// Storage can be missing or throw (private mode, blocked site data); the note then just shows again.
export function readWebUploadNoticeSeen(): boolean {
  try {
    return window.localStorage.getItem(WEB_UPLOAD_NOTICE_KEY) === '1';
  } catch {
    return false;
  }
}

export function markWebUploadNoticeSeen(): void {
  try {
    window.localStorage.setItem(WEB_UPLOAD_NOTICE_KEY, '1');
  } catch {
    // Not remembered: the note shows once more next time.
  }
}
