import type { McpToolHints } from '@bike4mind/mcp';
import type { ApprovalPrompt } from '../tools/types';
import type { ApprovalReasonCode } from './approvalReasons';

/** What an MCP tool's prompt adds so the approval pipeline can decide it like a built-in tool. */
export type McpApprovalFacts = Pick<
  ApprovalPrompt,
  'reasons' | 'reasonCodes' | 'stopCodes' | 'askInAuto' | 'askInFull' | 'effects'
>;

/** Leading verbs of a tool name that only read (`get_issue`, `listPullRequests`, `search`). */
const READ_VERBS: ReadonlySet<string> = new Set([
  'get',
  'list',
  'search',
  'read',
  'fetch',
  'find',
  'view',
  'show',
  'describe',
  'lookup',
  'count',
  'inspect',
  'browse',
  'retrieve',
]);

/** Leading verbs of a tool name that delete something on the server, which the floor holds. */
const DELETE_VERBS: ReadonlySet<string> = new Set(['delete', 'destroy', 'drop', 'purge', 'erase', 'wipe']);

/**
 * The facts an MCP tool call carries into the approval pipeline (ChatService.awaitApproval).
 *
 * The server's annotations (`readOnlyHint`, `destructiveHint`) are its own claims, so they only ever
 * make a call ask more, never less than its name: a tool marked read-only, or unmarked with a name
 * that only reads, runs as today. Any other tool stops "Approve for me" only for a fact the card
 * can name; a tool whose name deletes is held by the floor (hardFloor.ts) as a remote delete in every mode.
 */
export function mcpApprovalFacts(remoteName: string, hints?: McpToolHints): McpApprovalFacts {
  const verb = leadingVerb(remoteName);
  if (DELETE_VERBS.has(verb)) {
    return asks('remote-delete', 'Deletes something on the server, which cannot be undone.', true);
  }
  if (hints?.destructive === true && hints.readOnly !== true) {
    return asks('mcp-destructive', 'The server marks this tool as one that may destroy data.', false);
  }
  if (hints?.readOnly === false) {
    return asks('mcp-changes', 'The server marks this tool as one that changes things.', false);
  }
  if (hints?.readOnly === true || READ_VERBS.has(verb)) return {};
  return asks('mcp-unmarked', 'The server does not mark this tool as read-only.', false);
}

function asks(code: ApprovalReasonCode, sentence: string, everyMode: boolean): McpApprovalFacts {
  return {
    reasons: [sentence],
    reasonCodes: [code],
    stopCodes: { auto: [code], full: everyMode ? [code] : [] },
    // A remote delete is on the hard floor; the rest change things on the server.
    effects: [everyMode ? 'protected' : 'remote-write'],
    askInAuto: true,
    ...(everyMode ? { askInFull: true as const } : {}),
  };
}

/** The first word of a tool name in snake, kebab, dotted or camel case, lower-cased. */
function leadingVerb(name: string): string {
  const [first = ''] = name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[\s_.\-/]+/)
    .filter(word => word.length > 0);
  return first.toLowerCase();
}
