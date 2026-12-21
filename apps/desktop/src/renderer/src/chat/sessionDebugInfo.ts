import type { AppInfo } from '@shared/ipc';
import { redact } from '@shared/redact';

/** What the Agent View knows about a sub-session beyond its id and model (orchestrator/agentDebugInfo.ts). */
export type SubSessionDebugFacts = {
  /** Left out in Presenter mode. */
  title?: string;
  /** Root first, ending with the session itself. */
  parentChain: readonly string[];
  state: string;
  status?: string;
  effort?: string;
  approvalMode?: string;
  workingFolder?: string;
  branch?: string;
  /** A GitHub URL when the repo is known, else `#<n>`. */
  pr?: string;
  host?: string;
  createdAt: string;
  updatedAt: string;
  messageCount?: number;
  usdCost?: number;
  lastOutcome?: string;
};

export type SessionDebugInfoInput = {
  sessionId: string;
  /** The model selected for the session. */
  model: string;
  /** The model the last reply actually ran on, when known; printed beside `model` only when it differs. */
  ranModel?: string;
  /** The session's runtime engine, else the model's provider from the catalog ("anthropic", "ollama", ...); undefined when neither is known. */
  engine: string | undefined;
  /** Null when main could not be asked; the lines it feeds then say so rather than going missing. */
  appInfo: Pick<
    AppInfo,
    'appVersion' | 'buildChannel' | 'platform' | 'arch' | 'osVersion' | 'homeDirectory' | 'electronVersion'
  > | null;
  /** Set when copied from the Agent View, which adds the sub-session's place and state. */
  subSession?: SubSessionDebugFacts;
};

const PLATFORM_NAMES: Readonly<Record<string, string>> = {
  darwin: 'macOS',
  win32: 'Windows',
  linux: 'Linux',
};

const UNKNOWN = 'unknown';

function modelLine(model: string, ranModel: string | undefined): string {
  if (!ranModel) return model || UNKNOWN;
  return model && model !== ranModel ? `${ranModel} (selected: ${model})` : ranModel;
}

function describeOs(appInfo: NonNullable<SessionDebugInfoInput['appInfo']>): string {
  const name = PLATFORM_NAMES[appInfo.platform] ?? appInfo.platform;
  return `${name} ${appInfo.osVersion} (${appInfo.arch})`;
}

/** `<root> (orchestrator) > ... > <id>`; a root on its own is just its id. */
export function formatParentChainLine(chain: readonly string[]): string {
  return chain.map((id, index) => (index === 0 && chain.length > 1 ? `${id} (orchestrator)` : id)).join(' > ');
}

function subSessionLines(facts: SubSessionDebugFacts): { place: string[]; run: string[] } {
  const place = [
    ...(facts.title === undefined ? [] : [`Title: ${redact(facts.title)}`]),
    `Parent chain: ${formatParentChainLine(facts.parentChain)}`,
    `State: ${facts.status ? `${facts.state} (${facts.status})` : facts.state}`,
  ];
  const run = [
    `Effort: ${facts.effort || 'default'}`,
    `Approval mode: ${facts.approvalMode || 'default'}`,
    `Working folder: ${facts.workingFolder || 'none'}`,
    `Branch: ${facts.branch || 'none'}`,
    `PR: ${facts.pr || 'none'}`,
    `Host: ${facts.host || 'local'}`,
    `Created: ${facts.createdAt}`,
    `Updated: ${facts.updatedAt}`,
    `Messages: ${facts.messageCount ?? UNKNOWN}`,
    `Cost: ${facts.usdCost === undefined ? UNKNOWN : `$${facts.usdCost.toFixed(2)}`}`,
    `Last outcome: ${facts.lastOutcome ? redact(facts.lastOutcome) : 'none'}`,
  ];
  return { place, run };
}

/**
 * The plain-text block "Copy debug info" puts on the clipboard, for pasting into a bug report or
 * another session. Only identifiers and state: no prompt or transcript text, no tokens, emails or
 * account ids. Free-form text (title, last outcome) gets the full scrubber (shared/redact.ts); the
 * whole block then gets every rule but the opaque one, and the home folder is shortened to `~`.
 */
export function formatSessionDebugInfo({
  sessionId,
  model,
  ranModel,
  engine,
  appInfo,
  subSession,
}: SessionDebugInfoInput): string {
  const sub = subSession && subSessionLines(subSession);
  const lines = [
    'B4M Desktop debug info',
    `Session: ${sessionId}`,
    ...(sub?.place ?? []),
    `Engine: ${engine || UNKNOWN}`,
    `Model: ${modelLine(model, ranModel)}`,
    ...(sub?.run ?? []),
    `App: ${appInfo ? `${appInfo.appVersion} (${appInfo.buildChannel})` : UNKNOWN}`,
    `Electron: ${appInfo?.electronVersion || UNKNOWN}`,
    `OS: ${appInfo ? describeOs(appInfo) : UNKNOWN}`,
  ];
  // Opaque runs stay here: ids, paths and branch names would be eaten by that rule.
  const text = redact(lines.join('\n'), { opaque: false });
  const home = appInfo?.homeDirectory;
  return home ? text.split(home).join('~') : text;
}
