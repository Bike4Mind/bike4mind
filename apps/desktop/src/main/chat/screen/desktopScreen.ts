import { BrowserWindow, desktopCapturer, nativeImage, screen, systemPreferences } from 'electron';
import type { ScreenAccessState } from '@shared/hostProtocol';
import type { ScreenSource } from '../tools/types';

/**
 * The desktop as Electron sees it, in the terms the app's screen capture handlers need. Nothing
 * runs until a request calls it: no per-turn or startup cost. What the user is told about a
 * state is the host's to word (host/clientScreenCapturer.ts); this reports only the state.
 */
export interface DesktopScreen {
  /** Read on every call, never cached: the user can grant it in System Settings at any time. */
  access(): ScreenAccessState['state'];
  list(): Promise<ScreenSource[]>;
  /** A PNG at most `maxEdge` pixels on its long side; null when the source is gone or came back blank. */
  capture(id: string, maxEdge: number): Promise<Buffer | null>;
  /** The screen source of the display the focused window is on, else the first display's; null with none. */
  focusedScreenId(): Promise<string | null>;
  /** The PNG scaled to `factor` of its size, for a capture that is over what a reply may carry. */
  scale(png: Buffer, factor: number): Buffer;
}

function macAccess(): ScreenAccessState['state'] {
  const status = systemPreferences.getMediaAccessStatus('screen');
  if (status === 'granted') return 'granted';
  if (status === 'not-determined') return 'not-determined';
  return 'denied';
}

/**
 * desktopCapturer under a Wayland session only works through the portal's own picker, which a
 * tool call has no user at the keyboard to answer.
 */
function isWayland(): boolean {
  return process.env.XDG_SESSION_TYPE === 'wayland' || !!process.env.WAYLAND_DISPLAY;
}

export function desktopScreen(): DesktopScreen {
  return {
    access() {
      if (process.platform === 'darwin') return macAccess();
      if (process.platform === 'linux' && isWayland()) return 'unsupported';
      return 'granted';
    },
    async list() {
      // A zero thumbnail size skips capturing every window just to name them.
      const sources = await desktopCapturer.getSources({
        types: ['window', 'screen'],
        thumbnailSize: { width: 0, height: 0 },
      });
      return sources.map((source): ScreenSource => ({
        id: source.id,
        kind: source.id.startsWith('screen:') ? 'screen' : 'window',
        name: source.name,
      }));
    },
    async capture(id, maxEdge) {
      // Thumbnails are taken for every source of the requested type, so only that type is asked for.
      const sources = await desktopCapturer.getSources({
        types: [id.startsWith('screen:') ? 'screen' : 'window'],
        thumbnailSize: { width: maxEdge, height: maxEdge },
      });
      const thumbnail = sources.find(source => source.id === id)?.thumbnail;
      if (!thumbnail || thumbnail.isEmpty()) return null;
      return thumbnail.toPNG();
    },
    async focusedScreenId() {
      const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
      const focused = BrowserWindow.getFocusedWindow();
      const displayId = focused ? String(screen.getDisplayMatching(focused.getBounds()).id) : null;
      return (sources.find(source => source.display_id === displayId) ?? sources[0])?.id ?? null;
    },
    scale(png, factor) {
      const image = nativeImage.createFromBuffer(png);
      const { width } = image.getSize();
      return image.resize({ width: Math.max(1, Math.floor(width * factor)) }).toPNG();
    },
  };
}
