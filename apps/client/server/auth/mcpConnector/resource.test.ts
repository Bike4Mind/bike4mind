import { describe, expect, it } from 'vitest';
import { redirectUriHost } from './resource';

describe('redirectUriHost', () => {
  it.each([
    ['cursor://anysphere.cursor-mcp/cb', 'cursor://anysphere.cursor-mcp'],
    ['vscode://vscode.github-authentication/did', 'vscode://vscode.github-authentication'],
    ['https://x.example:8443/cb', 'x.example:8443'],
    ['https://X.Example/cb', 'x.example'],
    ['http://127.0.0.1:5555/cb', '127.0.0.1'],
    ['http://[::1]:3456/cb', '[::1]'],
    ['https://good.example@evil.example/cb', 'evil.example'],
    ['cursor:///cb', null],
    ['not a url', null],
  ])('%s -> %s', (redirectUri, expected) => {
    expect(redirectUriHost(redirectUri)).toBe(expected);
  });
});
