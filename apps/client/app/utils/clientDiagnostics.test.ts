// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { FEEDBACK_DIAGNOSTICS_LIMITS } from '@bike4mind/common';
import {
  getClientDiagnostics,
  installClientDiagnostics,
  recordFailedRequest,
  resetClientDiagnostics,
  toRouteTemplate,
} from './clientDiagnostics';

describe('toRouteTemplate', () => {
  it('drops the query string and the origin', () => {
    expect(toRouteTemplate('https://app.example.com/api/notebooks?token=secret&q=hello')).toBe('/api/notebooks');
  });

  it('replaces object ids, uuids and numbers with a placeholder', () => {
    expect(toRouteTemplate('/api/sessions/65f1a2b3c4d5e6f708192a3b/quests/12')).toBe(
      '/api/sessions/:redacted/quests/:redacted'
    );
    expect(toRouteTemplate('/api/files/123e4567-e89b-12d3-a456-426614174000')).toBe('/api/files/:redacted');
  });
});

describe('client diagnostics buffer', () => {
  beforeEach(() => resetClientDiagnostics());

  it('is empty until something is recorded', () => {
    expect(getClientDiagnostics()).toBeUndefined();
  });

  it('records a failed request as method, route template, status and request id only', () => {
    recordFailedRequest({
      method: 'post',
      url: '/api/sessions/65f1a2b3c4d5e6f708192a3b?draft=secret',
      status: 502,
      requestId: 'req-1',
    });

    const [entry] = getClientDiagnostics() ?? [];
    expect(entry).toMatchObject({
      kind: 'failed_request',
      method: 'POST',
      route: '/api/sessions/:redacted',
      status: 502,
      requestId: 'req-1',
    });
    expect(JSON.stringify(entry)).not.toContain('secret');
  });

  it('keeps only the newest entries once the cap is exceeded', () => {
    for (let index = 0; index < 35; index += 1) {
      recordFailedRequest({ method: 'GET', url: `/api/n/${index}x`, status: 500, requestId: `req-${index}` });
    }

    const entries = getClientDiagnostics() ?? [];
    expect(entries).toHaveLength(FEEDBACK_DIAGNOSTICS_LIMITS.maxEntries);
    expect(entries.at(-1)?.requestId).toBe('req-34');
    expect(entries[0]?.requestId).toBe('req-15');
  });

  it('captures console errors and unhandled rejections, keeping only the first console argument', () => {
    const original = console.error;
    const sink = vi.fn();
    console.error = sink;
    installClientDiagnostics();

    console.error('Axios Error:', { password: 'hunter2' });
    window.dispatchEvent(
      Object.assign(new Event('unhandledrejection'), { reason: new Error('lost https://x.test/a?b=secret') })
    );
    installClientDiagnostics();
    console.error('after second install');

    const entries = getClientDiagnostics() ?? [];
    expect(entries.map(entry => entry.kind)).toEqual(['console_error', 'unhandled_rejection', 'console_error']);
    expect(entries[0]?.message).toBe('Axios Error:');
    expect(entries[1]?.message).not.toContain('secret');
    expect(sink).toHaveBeenCalledTimes(2);
    console.error = original;
  });

  it('reduces URLs and paths in message text to route templates but leaves prose alone', () => {
    installClientDiagnostics();
    const reject = (reason: unknown) =>
      window.dispatchEvent(Object.assign(new Event('unhandledrejection'), { reason }));

    reject('Failed (/api/sessions/65f1a2b3c4d5e6f708192a3b/quests?draft=secret) why? and/or 1/2');
    reject(new Error('GET https://app.example.com/api/files/12?token=abc failed'));

    const [first, second] = getClientDiagnostics() ?? [];
    expect(first?.message).toBe('Failed (/api/sessions/:redacted/quests) why? and/or 1/2');
    expect(second?.message).toBe('Error: GET /api/files/:redacted failed');
  });
});
