import { describe, expect, it } from 'vitest';
import { progressView } from './HostStatus';

describe('progressView', () => {
  it('counts the runtime download in megabytes, with a bar when the size is known', () => {
    expect(progressView({ phase: 'downloadingRuntime', receivedBytes: 34_200_000, totalBytes: 58_000_000 })).toEqual({
      text: 'Downloading runtime (34 of 58 MB)',
      value: 59,
    });
    expect(progressView({ phase: 'downloadingRuntime', receivedBytes: 12_000_000, totalBytes: null })).toEqual({
      text: 'Downloading runtime (12 MB)',
    });
  });

  it('names the machine the runtime is copied to', () => {
    expect(
      progressView({ phase: 'uploadingRuntime', sentBytes: 29_000_000, totalBytes: 58_000_000 }, 'devbox')
    ).toEqual({ text: 'Copying runtime to devbox (29 of 58 MB)', value: 50 });
    expect(progressView({ phase: 'uploadingRuntime', sentBytes: 0, totalBytes: 58_000_000 }).text).toBe(
      'Copying runtime to the machine (0 of 58 MB)'
    );
  });

  it('keeps the steps that follow as they were', () => {
    expect(progressView({ phase: 'uploading', sentBytes: 5, totalBytes: 10 })).toEqual({
      text: 'Uploading',
      value: 50,
    });
    expect(progressView({ phase: 'verifying' })).toEqual({ text: 'Verifying the upload' });
    expect(progressView(null)).toEqual({ text: 'Starting' });
  });
});
