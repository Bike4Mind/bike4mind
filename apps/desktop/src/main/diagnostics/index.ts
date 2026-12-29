import { homedir } from 'node:os';
import { dirname } from 'node:path';
import { ipcMain, type WebContents } from 'electron';
import { IPC_CHANNELS } from '@shared/ipc';
import { platformName } from '@shared/platformName';
import { currentVersion } from '../appVersion';
import { BUILD_CHANNEL } from '../buildChannel';
import { FeedbackDiagnostics, type ChatSource, type DiagnosticsProvider } from './FeedbackDiagnostics';
import { createDiagnosticsRedactor } from './redaction';

let instance: FeedbackDiagnostics | null = null;

/** The .app bundle on macOS, else the folder the app runs from. */
function appRoot(): string {
  return /^.*?\.app(?=\/)/.exec(process.execPath)?.[0] ?? dirname(process.execPath);
}

/** The app's one instance. Built on first use, so importing this module reads nothing. */
export function feedbackDiagnostics(): FeedbackDiagnostics {
  instance ??= new FeedbackDiagnostics({
    redact: createDiagnosticsRedactor({ home: homedir(), appRoots: [appRoot()] }),
    appFacts: () => [
      ['app_version', currentVersion()],
      ['channel', BUILD_CHANNEL],
      ['os', `${platformName(process.platform)} ${process.getSystemVersion()} ${process.arch}`],
    ],
    warn: message => console.warn(message),
  });
  return instance;
}

/** Adds an engine's own lines to reports about chats it runs; see FeedbackDiagnostics.registerProvider. */
export function registerDiagnosticsProvider(engineId: string, provider: DiagnosticsProvider): () => void {
  return feedbackDiagnostics().registerProvider(engineId, provider);
}

/** Serves the feedback dialog's preview and the errors windows show. */
export function registerDiagnostics(chats: ChatSource): void {
  const diagnostics = feedbackDiagnostics();
  diagnostics.setChatSource(chats);
  const followed = new WeakSet<WebContents>();
  ipcMain.handle(IPC_CHANNELS.diagnosticsCollect, (event, request: unknown) => {
    const { sender } = event;
    const { id } = sender;
    if (!followed.has(sender)) {
      followed.add(sender);
      sender.once('destroyed', () => diagnostics.release(id));
    }
    return diagnostics.preview(id, request);
  });
  ipcMain.on(IPC_CHANNELS.diagnosticsReportShown, (_event, error: unknown) => diagnostics.recordShownError(error));
}

export { contextEntry, type ContextEntry, type DiagnosticsProvider } from './FeedbackDiagnostics';
