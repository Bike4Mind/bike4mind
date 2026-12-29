import { describe, expect, it } from 'vitest';
import { ANY_URL_CONNECTION_ALLOWLIST, connectionAllowlistFromCsp } from './connectionAllowlist';

describe('connectionAllowlistFromCsp', () => {
  it('lists each origin in the CSP once, reducing exact paths to their origin', () => {
    const csp =
      "default-src 'none'; script-src 'unsafe-inline' https://unpkg.com https://app.example.com/static/lib/chart.js@4.x.js; " +
      'style-src https://unpkg.com; img-src data: blob: http://localhost:3000';
    expect(connectionAllowlistFromCsp(csp)).toBe(
      '(response-origin "https://unpkg.com/*" "https://app.example.com/*" "http://localhost:3000/*"); redirects=allow'
    );
  });

  it('allows only the response origin when the CSP names no host', () => {
    expect(connectionAllowlistFromCsp("default-src 'none'; img-src data: https:")).toBe(
      '(response-origin); redirects=allow'
    );
  });
});

describe('ANY_URL_CONNECTION_ALLOWLIST', () => {
  it('allows every URL and does not opt in to WebRTC', () => {
    expect(ANY_URL_CONNECTION_ALLOWLIST).toBe('(response-origin "*://*:*/*"); redirects=allow');
  });
});
