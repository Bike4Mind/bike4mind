import { describe, expect, it } from 'vitest';
import { isDrivableUrl, planLaunch } from './launchCommand';

describe('planLaunch', () => {
  it("appends electron-vite's own flag to a direct electron-vite command", () => {
    expect(planLaunch('pnpm exec electron-vite dev', 9333, null)).toEqual({
      ok: true,
      command: 'pnpm exec electron-vite dev --remoteDebuggingPort 9333',
    });
  });

  it("appends Chromium's flag to a plain electron command, keeping env assignments in front", () => {
    expect(planLaunch('B4M_DEFAULT_API_URL=https://example.test npx electron .', 4000, null)).toEqual({
      ok: true,
      command: 'B4M_DEFAULT_API_URL=https://example.test npx electron . --remote-debugging-port=4000',
    });
  });

  it('resolves a package script and passes the flag the way each runner forwards arguments', () => {
    const scripts = { dev: 'electron-vite dev', start: 'electron .' };
    expect(planLaunch('pnpm dev', 1, scripts)).toEqual({ ok: true, command: 'pnpm dev --remoteDebuggingPort 1' });
    expect(planLaunch('npm run start', 1, scripts)).toEqual({
      ok: true,
      command: 'npm run start -- --remote-debugging-port=1',
    });
    expect(planLaunch('yarn dev', 1, scripts)).toEqual({ ok: true, command: 'yarn dev --remoteDebuggingPort 1' });
  });

  it('refuses commands that are not an Electron launcher', () => {
    expect(planLaunch('pnpm dev', 1, { dev: 'next dev' }).ok).toBe(false);
    expect(planLaunch('open -a Safari', 1, null).ok).toBe(false);
    expect(planLaunch('pnpm dev', 1, null).ok).toBe(false);
  });

  it('refuses compound commands, so the flag cannot land on a different program', () => {
    for (const command of [
      'pnpm build && electron .',
      'electron . ; curl x',
      'electron . | tee log',
      'electron $(echo .)',
    ]) {
      expect(planLaunch(command, 1, null)).toMatchObject({ ok: false });
    }
  });

  it('refuses a debugging port the model chose itself', () => {
    expect(planLaunch('electron . --remote-debugging-port=9222', 1, null)).toMatchObject({ ok: false });
    expect(planLaunch('pnpm exec electron-vite dev --remoteDebuggingPort 9222', 1, null)).toMatchObject({ ok: false });
  });
});

describe('isDrivableUrl', () => {
  it("allows the app's own pages: shipped files and loopback dev servers", () => {
    expect(isDrivableUrl('file:///Applications/App.app/index.html')).toBe(true);
    expect(isDrivableUrl('http://localhost:5173/#/chat')).toBe(true);
    expect(isDrivableUrl('http://127.0.0.1:5173/')).toBe(true);
    expect(isDrivableUrl('http://[::1]:5173/')).toBe(true);
  });

  it('refuses hosted pages and other schemes', () => {
    expect(isDrivableUrl('https://app.example.com/login')).toBe(false);
    expect(isDrivableUrl('http://localhost.example.com/')).toBe(false);
    expect(isDrivableUrl('devtools://devtools/bundled/inspector.html')).toBe(false);
    expect(isDrivableUrl('not a url')).toBe(false);
  });
});
