import type { AppInfo } from '@shared/ipc';

export type SessionDebugInfoInput = {
  sessionId: string;
  model: string;
  /** The model's provider from the catalog ("anthropic", "ollama", ...); undefined when the catalog does not list it. */
  engine: string | undefined;
  /** Null when main could not be asked; the lines it feeds then say so rather than going missing. */
  appInfo: Pick<AppInfo, 'appVersion' | 'buildChannel' | 'platform' | 'arch' | 'osVersion' | 'homeDirectory'> | null;
};

const PLATFORM_NAMES: Readonly<Record<string, string>> = {
  darwin: 'macOS',
  win32: 'Windows',
  linux: 'Linux',
};

const UNKNOWN = 'unknown';

function describeOs(appInfo: NonNullable<SessionDebugInfoInput['appInfo']>): string {
  const name = PLATFORM_NAMES[appInfo.platform] ?? appInfo.platform;
  return `${name} ${appInfo.osVersion} (${appInfo.arch})`;
}

/**
 * The plain-text block "Copy debug info" puts on the clipboard, for pasting into a bug report.
 * Only identifiers that help triage: no tokens, emails or account ids. A value that somehow
 * carries the home folder (a local model's path, say) has it shortened to `~`.
 */
export function formatSessionDebugInfo({ sessionId, model, engine, appInfo }: SessionDebugInfoInput): string {
  const lines = [
    'B4M Desktop debug info',
    `Session: ${sessionId}`,
    `App: ${appInfo ? `${appInfo.appVersion} (${appInfo.buildChannel})` : UNKNOWN}`,
    `Engine: ${engine || UNKNOWN}`,
    `Model: ${model || UNKNOWN}`,
    `OS: ${appInfo ? describeOs(appInfo) : UNKNOWN}`,
  ];
  const text = lines.join('\n');
  const home = appInfo?.homeDirectory;
  return home ? text.split(home).join('~') : text;
}
