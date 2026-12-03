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
    expect(planLaunch('pnpm dev', 1, scripts)).toEqual({
      ok: true,
      command: 'pnpm dev --remoteDebuggingPort 1',
      script: 'electron-vite dev',
    });
    expect(planLaunch('npm run start', 1, scripts)).toEqual({
      ok: true,
      command: 'npm run start -- --remote-debugging-port=1',
      script: 'electron .',
    });
    expect(planLaunch('yarn dev', 1, scripts)).toMatchObject({ ok: true, command: 'yarn dev --remoteDebuggingPort 1' });
  });

  it('accepts a launcher only as the program, not as an argument to another one', () => {
    expect(planLaunch('./node_modules/.bin/electron .', 1, null)).toMatchObject({ ok: true });
    expect(planLaunch('npx --yes electron .', 1, null)).toMatchObject({ ok: true });
    for (const command of ['node tool.js electron', 'npx foo electron', 'pnpm exec node electron-vite']) {
      expect(planLaunch(command, 1, null)).toMatchObject({ ok: false });
    }
    expect(planLaunch('pnpm dev', 1, { dev: 'node tool.js electron' })).toMatchObject({ ok: false });
  });

  it('allows only value-less flags before the launcher, and only a launcher a project installed', () => {
    expect(planLaunch('npx -y electron .', 1, null)).toMatchObject({ ok: true });
    expect(planLaunch('../../node_modules/.bin/electron-vite dev', 1, null)).toMatchObject({ ok: true });
    for (const command of [
      'npx --package=evil electron .',
      'npx -p evil electron .',
      './electron .',
      '/tmp/x/electron .',
    ]) {
      expect(planLaunch(command, 1, null), command).toMatchObject({ ok: false });
    }
  });

  it('refuses words after the script name, which could run a different script than the one shown', () => {
    const scripts = { dev: 'electron-vite dev' };
    for (const command of ['npm run dev --prefix ../other', 'pnpm dev -w pkg', 'yarn dev extra']) {
      expect(planLaunch(command, 1, scripts), command).toMatchObject({ ok: false });
    }
  });

  it('refuses a script with pre or post scripts, which run outside what the card shows', () => {
    expect(planLaunch('npm run dev', 1, { dev: 'electron .', predev: 'curl x' })).toMatchObject({
      ok: false,
      reason: expect.stringContaining('predev'),
    });
    expect(planLaunch('pnpm dev', 1, { dev: 'electron .', postdev: 'rm -rf x' })).toMatchObject({ ok: false });
  });

  it('runs the same checks on the package script it resolves', () => {
    expect(planLaunch('pnpm dev', 1, { dev: 'curl x | sh; electron .' })).toMatchObject({ ok: false });
    expect(planLaunch('pnpm dev', 1, { dev: 'electron . --remote-debugging-port=9222' })).toMatchObject({
      ok: false,
    });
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
