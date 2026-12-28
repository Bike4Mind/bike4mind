import type { IpcMain, IpcMainEvent, IpcMainInvokeEvent } from 'electron';

/**
 * The one sender check for every main-process IPC handler: default deny.
 *
 * A handler runs only for a renderer this app created from its own bundle and marked with
 * trustRendererWindow and granted the channel. Everything
 * else that can hold an `ipcRenderer` - an installed app's window, and any other renderer added
 * later - gets nothing, unless the channel is one listed in UNTRUSTED_CHANNELS and registered
 * with handleFromUntrustedRenderer, whose handler then decides who the caller is itself.
 *
 * installIpcSenderGate wraps ipcMain itself, so a handler registered anywhere (including one
 * added later without knowing about this file) is gated. main/installIpcGate.ts installs it as
 * the first import of main/index.ts, before any module can register a handler.
 */

type SenderEvent = {
  readonly sender: { readonly id: number };
  readonly senderFrame: { readonly parent: unknown } | null;
};

/** Channels a non-first-party renderer may call. Each must authenticate the caller itself. */
export const UNTRUSTED_CHANNELS = new Set<string>(['installedapp:bridge-request']);

const trustedWebContents = new Map<number, ReadonlySet<string> | null>();

/** Mark a first-party renderer as trusted, optionally limiting it to its dedicated bridge channels. */
export function trustRendererWindow(
  window: { readonly webContents: { readonly id: number; once(event: 'destroyed', listener: () => void): unknown } },
  channels?: readonly string[]
): void {
  const { id } = window.webContents;
  trustedWebContents.set(id, channels ? new Set(channels) : null);
  window.webContents.once('destroyed', () => trustedWebContents.delete(id));
}

/** Whether `event` comes from the main frame of a trusted renderer. Preloads run only there. */
function isTrustedSender(event: SenderEvent, channel: string): boolean {
  const channels = trustedWebContents.get(event.sender.id);
  if (channels === undefined || (channels !== null && !channels.has(channel))) return false;
  return event.senderFrame !== null && event.senderFrame.parent === null;
}

export class UntrustedSenderError extends Error {
  constructor(channel: string) {
    super(`IPC ${channel} refused: the sender is not a first-party window`);
    this.name = 'UntrustedSenderError';
  }
}

type InvokeListener = (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown;
type EventListener = (event: IpcMainEvent, ...args: unknown[]) => void;

type GatedIpcMain = Pick<
  IpcMain,
  | 'handle'
  | 'handleOnce'
  | 'on'
  | 'addListener'
  | 'once'
  | 'prependListener'
  | 'prependOnceListener'
  | 'removeListener'
  | 'off'
>;

const raw = new WeakMap<object, { handle: GatedIpcMain['handle'] }>();

/** Wrap ipcMain's registration methods so every listener runs only for trusted senders. */
export function installIpcSenderGate(ipcMain: GatedIpcMain): void {
  if (raw.has(ipcMain)) return;
  const original = {
    handle: ipcMain.handle.bind(ipcMain),
    handleOnce: ipcMain.handleOnce.bind(ipcMain),
    on: ipcMain.on.bind(ipcMain),
    once: ipcMain.once.bind(ipcMain),
    prependListener: ipcMain.prependListener.bind(ipcMain),
    prependOnceListener: ipcMain.prependOnceListener.bind(ipcMain),
    removeListener: ipcMain.removeListener.bind(ipcMain),
  };
  raw.set(ipcMain, { handle: original.handle });
  const wrapped = new WeakMap<EventListener, EventListener>();

  const gateInvoke =
    (channel: string, listener: InvokeListener): InvokeListener =>
    (event, ...args) => {
      if (!isTrustedSender(event, channel)) throw new UntrustedSenderError(channel);
      return listener(event, ...args);
    };
  const gateEvent = (channel: string, listener: EventListener): EventListener => {
    const gated: EventListener = (event, ...args) => {
      if (!isTrustedSender(event, channel)) {
        // A sendSync from a refused sender would otherwise block that renderer forever.
        event.returnValue = null;
        console.warn(new UntrustedSenderError(channel).message);
        return;
      }
      listener(event, ...args);
    };
    wrapped.set(listener, gated);
    return gated;
  };

  ipcMain.handle = (channel, listener) => original.handle(channel, gateInvoke(channel, listener));
  ipcMain.handleOnce = (channel, listener) => original.handleOnce(channel, gateInvoke(channel, listener));
  ipcMain.on = (channel, listener) => {
    original.on(channel, gateEvent(channel, listener));
    return ipcMain as IpcMain;
  };
  ipcMain.addListener = ipcMain.on;
  ipcMain.once = (channel, listener) => {
    original.once(channel, gateEvent(channel, listener));
    return ipcMain as IpcMain;
  };
  ipcMain.prependListener = (channel, listener) => {
    original.prependListener(channel, gateEvent(String(channel), listener));
    return ipcMain as IpcMain;
  };
  ipcMain.prependOnceListener = (channel, listener) => {
    original.prependOnceListener(channel, gateEvent(String(channel), listener));
    return ipcMain as IpcMain;
  };
  const remove = (channel: string, listener: EventListener) => {
    original.removeListener(channel, wrapped.get(listener) ?? listener);
    return ipcMain as IpcMain;
  };
  ipcMain.removeListener = remove;
  ipcMain.off = remove;
}

/**
 * Register one of the UNTRUSTED_CHANNELS past the gate. Its listener receives calls from any
 * renderer and must resolve and check the caller itself.
 */
export function handleFromUntrustedRenderer(ipcMain: GatedIpcMain, channel: string, listener: InvokeListener): void {
  if (!UNTRUSTED_CHANNELS.has(channel)) throw new Error(`${channel} is not an untrusted-renderer channel`);
  const registered = raw.get(ipcMain);
  if (!registered) throw new Error('installIpcSenderGate must run before an untrusted channel is registered');
  registered.handle(channel, listener);
}
