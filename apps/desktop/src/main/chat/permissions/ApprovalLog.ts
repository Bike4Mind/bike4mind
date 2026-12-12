import type { ChatApprovalMode, ChatToolApproval } from '@shared/chat';
import type { SandboxRoute } from './approvalReasons';
import type { NetworkHost, ProxyFallbackReason } from '../tools/sandboxNetwork';
import type { ProxyDeferral } from '../tools/sandboxRouting';
import { redact } from '../../../shared/redact';
import { JsonlLog } from '../JsonlLog';
import type { McpToolHints } from '@bike4mind/mcp';
import type { ApprovalReasonCode } from './approvalReasons';
import type { LoggedPart } from './approvalWhy';

/** One line of the log: one approval decision. */
export type ApprovalLogEntry = {
  /** ISO. */
  ts: string;
  /** The build that wrote the entry, canary suffix included. Absent on entries logged before it existed. */
  appVersion?: string;
  sessionId: string;
  sessionTitle?: string;
  mode?: ChatApprovalMode;
  /** The project folder the session belongs to, so a summary can group by project. */
  project?: string;
  tool: string;
  /** See summarizeToolInput. */
  input: string;
  /** Length of the redacted input before it was capped, so a cut `input` can be told from a whole one. */
  inputChars?: number;
  inputTruncated?: true;
  /** What "always allow" would remember for each sub-command (`git commit *`), redacted like `input`. */
  patterns?: string[];
  /**
   * What the kernel decided for each part of the call: every sub-command in script order (so they line up with
   * `patterns`), then each folder and the call as a whole. Absent where no decision was made (a tool that does not
   * go through the kernel, entries logged before it).
   */
  parts?: LoggedPart[];
  /** What made the gate show a card; on every entry whose `approval.asked` is true, `unknown` when no cause was recorded. */
  askedFor?: ApprovalReasonCode[];
  /** Every reason code on the tool's prompt, including ones that did not stop the call (`outbound` in Approve for me). */
  reasonCodes?: ApprovalReasonCode[];
  /** An MCP tool's own annotations, as its server declared them. */
  mcpHints?: McpToolHints;
  /** Shell commands only, while the sandbox setting is on: whether this one was routed into the sandbox. */
  sandboxed?: boolean;
  /** Why a call ran outside the full sandbox without asking: it needs the network, signs, or starts its own sandbox. */
  sandboxRoute?: SandboxRoute;
  /** `network` route only: a proxyable call kept outside for now, and why (tools/sandboxRouting.ts). */
  proxyDeferred?: ProxyDeferral;
  /** `proxy` route only: the tool call's id, which its `proxy-run` line carries too. */
  callId?: string;
  approval: ChatToolApproval;
};

/**
 * The second line of a `proxy`-route call, written when it ends (tools/sandboxNetwork.ts). It has no `approval`, so
 * readers of decisions (approvalSummary.ts `readApprovalLog`) skip it.
 */
export type ProxyRunLogEntry = {
  /** ISO. */
  ts: string;
  event: 'proxy-run';
  sessionId: string;
  callId: string;
  tool: string;
  /** Each host the call reached or was refused. */
  networkHosts: NetworkHost[];
  /** Why the call ran outside after all, as it would have without the proxy. */
  proxyFallback?: ProxyFallbackReason;
};

/** Long enough that nearly every logged command can be replayed whole when the log is analysed. */
const INPUT_SUMMARY_MAX = 4000;

/**
 * What a call was asked to do, short enough for a log line: the command for a shell tool, the
 * path for a file tool, otherwise the arguments as JSON. Credentials are scrubbed, because the
 * log outlives the conversation; capped at INPUT_SUMMARY_MAX characters.
 */
export function summarizeToolInput(input: Record<string, unknown>): string {
  return describeToolInput(input).input;
}

/** `summarizeToolInput` plus how long the redacted text was, and whether the cap cut it. */
export function describeToolInput(
  input: Record<string, unknown>
): Pick<ApprovalLogEntry, 'input' | 'inputChars' | 'inputTruncated'> {
  const named = [input.command, input.path, input.file_path, input.url].find(
    (value): value is string => typeof value === 'string'
  );
  const text = redact(named ?? JSON.stringify(input));
  if (text.length <= INPUT_SUMMARY_MAX) return { input: text, inputChars: text.length };
  return { input: `${text.slice(0, INPUT_SUMMARY_MAX)}...`, inputChars: text.length, inputTruncated: true };
}

/**
 * An append-only JSON-lines record of every approval decision, across sessions, so "who let
 * this run?" has an answer even after the conversation is gone. Writing and rotation live in
 * JsonlLog.
 */
export class ApprovalLog extends JsonlLog<ApprovalLogEntry | ProxyRunLogEntry> {
  constructor(
    filePath: string,
    warn: (message: string) => void,
    maxBytes?: number,
    private readonly appVersion?: string
  ) {
    super(filePath, warn, 'PERMISSIONS: could not write the approval log', maxBytes);
  }

  /** One approval decision. */
  override append(entry: ApprovalLogEntry): Promise<void> {
    return super.append(this.appVersion ? { ...entry, appVersion: this.appVersion } : entry);
  }

  /** The `proxy-run` line of a call routed through the sandbox proxy, on the same write chain as the decisions. */
  appendProxyRun(entry: ProxyRunLogEntry): Promise<void> {
    return super.append(entry);
  }
}
