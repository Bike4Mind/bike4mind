// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import {
  applyWebUploadEvent,
  markWebUploadNoticeSeen,
  NO_WEB_UPLOADS,
  readWebUploadNoticeSeen,
  showWebUploadNotice,
  uploadChipLabel,
  WEB_UPLOAD_NOTICE_KEY,
} from './webUploadState';

describe('webUploadState', () => {
  afterEach(() => window.localStorage.clear());

  it('tracks the latest state per attachment and ignores other events', () => {
    const uploading = applyWebUploadEvent(NO_WEB_UPLOADS, {
      type: 'web-upload',
      sessionId: 's',
      attachmentId: 'a',
      state: 'uploading',
    });
    const sent = applyWebUploadEvent(uploading, {
      type: 'web-upload',
      sessionId: 's',
      attachmentId: 'a',
      state: 'sent',
    });
    expect(sent).toEqual({ a: 'sent' });
    expect(applyWebUploadEvent(sent, { type: 'web-upload', sessionId: 's', attachmentId: 'a', state: 'sent' })).toBe(
      sent
    );
    expect(applyWebUploadEvent(sent, { type: 'context-trimmed', sessionId: 's', dropped: 1 })).toBe(sent);
  });

  it('shows the note only for files in a synced chat the user has not sent files from before', () => {
    expect(showWebUploadNotice(true, 1, false)).toBe(true);
    expect(showWebUploadNotice(false, 1, false)).toBe(false);
    expect(showWebUploadNotice(true, 0, false)).toBe(false);
    expect(showWebUploadNotice(true, 2, true)).toBe(false);
  });

  it('remembers that the note was seen', () => {
    expect(readWebUploadNoticeSeen()).toBe(false);
    markWebUploadNoticeSeen();
    expect(window.localStorage.getItem(WEB_UPLOAD_NOTICE_KEY)).toBe('1');
    expect(readWebUploadNoticeSeen()).toBe(true);
  });

  it('labels every state', () => {
    expect(['uploading', 'scanning', 'sent', 'failed'].map(s => uploadChipLabel(s as never))).toEqual([
      'Uploading...',
      'Checking...',
      'Sent',
      'Not uploaded',
    ]);
  });
});
