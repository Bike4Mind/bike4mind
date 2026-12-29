import { BrowserWindow } from 'electron';

const agentBrowserWindows = new WeakSet<BrowserWindow>();
const developerWindows = new WeakSet<BrowserWindow>();
const companionWindows = new WeakSet<BrowserWindow>();
const installedAppWindows = new WeakSet<BrowserWindow>();
const exportWindows = new WeakSet<BrowserWindow>();

/** The agent's hidden browser windows are not app windows: see {@link appWindows}. */
export function markAgentBrowserWindow(window: BrowserWindow): void {
  agentBrowserWindows.add(window);
}

/** The developer log window is not an app window either, and for the same reasons. */
export function markDeveloperWindow(window: BrowserWindow): void {
  developerWindows.add(window);
}

/**
 * The floating mini Tavern (main/watch) is not an app window either. It has its own narrow preload
 * and is fed by the watch service, so it gets no app broadcasts. It also must not count as "the app
 * is open": while it is the only window, the dock badge and notifications stay with main, and
 * reopening from the dock still builds a real window.
 */
export function markCompanionWindow(window: BrowserWindow): void {
  companionWindows.add(window);
}

/**
 * An installed app's window (main/apps) runs someone's artifact, not this app's renderer: it has
 * its own narrow preload, must never receive app broadcasts, and is not "the app is open".
 */
export function markInstalledAppWindow(window: BrowserWindow): void {
  installedAppWindows.add(window);
}

/** The hidden window that renders a local production export (main/chat/productions/localExport). */
export function markExportWindow(window: BrowserWindow): void {
  exportWindows.add(window);
}

/**
 * The windows the user sees. `BrowserWindow.getAllWindows()` also returns the agent's hidden
 * browsers and the developer log window, none of which must receive app IPC, keep "reopen from
 * the dock" from firing, or keep the app alive after its last real window closes.
 */
export function appWindows(): BrowserWindow[] {
  return BrowserWindow.getAllWindows().filter(
    window =>
      !agentBrowserWindows.has(window) &&
      !developerWindows.has(window) &&
      !companionWindows.has(window) &&
      !installedAppWindows.has(window) &&
      !exportWindows.has(window)
  );
}

/**
 * The window that should answer a renderer-side request: the focused one if it is an app window,
 * else the first app window. `BrowserWindow.getFocusedWindow()` alone can return the developer log
 * or an agent browser, which have no app listeners, so the request would go unanswered.
 */
export function focusedAppWindow(): BrowserWindow | undefined {
  const windows = appWindows();
  const focused = BrowserWindow.getFocusedWindow();
  return windows.find(window => window === focused) ?? windows[0];
}
