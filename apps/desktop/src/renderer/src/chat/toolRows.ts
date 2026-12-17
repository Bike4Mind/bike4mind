import type { ChatToolCall, ChatToolStatus } from '@shared/chat';
import { CHECKING_BACKGROUND_OUTPUT } from '@shared/agentActivity';
import { isWebToolCallId } from '@shared/claudeImport';
import { own } from '@shared/ownKeys';
import { grantedRowLabel, parseDirectoryOutcome, REQUEST_DIRECTORY_TOOL_NAME } from '@shared/directoryRequest';
import { MODEL_REQUEST_REFUSED } from '@shared/orchestration';
import { ASK_USER_TOOL_NAME, parseOutcome, parseQuestions } from '@shared/questions';
import { WEB_FETCH_TOOL_NAME, hostOf } from '@shared/webSearch';

/**
 * How each tool is spoken about in the transcript.
 *
 * The rows read as prose ("Ran 3 commands"), but every word of them comes from this table plus
 * the call's own argument - no model round trip writes a summary, because a request and its
 * latency per tool call would be a high price for a label.
 */
interface ToolPhrases {
  /**
   * Past tense, prefixing the call's own argument: "Read" + "src/app.ts". Left out when the
   * argument is prose rather than a name (a generation prompt), where the bare phrase reads
   * better.
   */
  did?: string;
  /** Past tense with nothing to name: "Read a file". */
  didAlone: string;
  /** Infinitive form of `did`, for the statuses where the past tense would claim too much. */
  to?: string;
  /** Infinitive form of `didAlone`. */
  toAlone: string;
  /** Consecutive calls to this tool, collapsed. */
  many: (count: number) => string;
  /** Present tense, for the status line while the call is still running. */
  active: string;
}

const PHRASES: Record<string, ToolPhrases> = {
  file_read: {
    did: 'Read',
    didAlone: 'Read a file',
    to: 'read',
    toAlone: 'read a file',
    many: n => `Read ${n} files`,
    active: 'Reading files...',
  },
  glob_files: {
    did: 'Searched for',
    didAlone: 'Searched for files',
    to: 'search for',
    toAlone: 'search for files',
    many: n => `Ran ${n} file searches`,
    active: 'Searching for files...',
  },
  grep_search: {
    did: 'Searched for',
    didAlone: 'Searched the project',
    to: 'search for',
    toAlone: 'search the project',
    many: n => `Ran ${n} searches`,
    active: 'Searching...',
  },
  todo_write: {
    didAlone: 'Updated the plan',
    toAlone: 'update the plan',
    many: n => `Updated the plan ${n} times`,
    active: 'Updating the plan...',
  },
  TaskCreate: {
    didAlone: 'Added to the plan',
    toAlone: 'add to the plan',
    many: n => `Added ${n} plan items`,
    active: 'Updating the plan...',
  },
  TaskUpdate: {
    didAlone: 'Updated the plan',
    toAlone: 'update the plan',
    many: n => `Updated the plan ${n} times`,
    active: 'Updating the plan...',
  },
  ask_user: {
    did: 'Asked:',
    didAlone: 'Asked a question',
    to: 'ask',
    toAlone: 'ask a question',
    many: n => `Asked ${n} questions`,
    active: 'Asking a question...',
  },
  request_directory: {
    did: 'Asked for',
    didAlone: 'Asked for a folder',
    to: 'get',
    toAlone: 'get a folder',
    many: n => `Asked for ${n} folders`,
    active: 'Asking for a folder...',
  },
  // A successful call names the PR through its label; these cover a refusal and the running row.
  set_session_pull_request: {
    did: "Set the session's PR to",
    didAlone: "Changed the session's PR",
    to: "set the session's PR to",
    toAlone: "change the session's PR",
    many: n => `Changed the session's PR ${n} times`,
    active: "Changing the session's PR...",
  },
  mcp_list_servers: {
    didAlone: 'Listed MCP servers',
    toAlone: 'list MCP servers',
    many: n => `Listed MCP servers ${n} times`,
    active: 'Listing MCP servers...',
  },
  mcp_add_server: {
    did: 'Added MCP server',
    didAlone: 'Added an MCP server',
    to: 'add MCP server',
    toAlone: 'add an MCP server',
    many: n => `Added ${n} MCP servers`,
    active: 'Adding an MCP server...',
  },
  mcp_update_server: {
    did: 'Changed MCP server',
    didAlone: 'Changed an MCP server',
    to: 'change MCP server',
    toAlone: 'change an MCP server',
    many: n => `Changed ${n} MCP servers`,
    active: 'Changing an MCP server...',
  },
  mcp_set_server_enabled: {
    did: 'Switched MCP server',
    didAlone: 'Switched an MCP server on or off',
    to: 'switch MCP server',
    toAlone: 'switch an MCP server on or off',
    many: n => `Switched ${n} MCP servers`,
    active: 'Switching an MCP server...',
  },
  mcp_reconnect_server: {
    did: 'Reconnected MCP server',
    didAlone: 'Reconnected an MCP server',
    to: 'reconnect MCP server',
    toAlone: 'reconnect an MCP server',
    many: n => `Reconnected ${n} MCP servers`,
    active: 'Reconnecting an MCP server...',
  },
  mcp_remove_server: {
    did: 'Removed MCP server',
    didAlone: 'Removed an MCP server',
    to: 'remove MCP server',
    toAlone: 'remove an MCP server',
    many: n => `Removed ${n} MCP servers`,
    active: 'Removing an MCP server...',
  },
  explore: {
    did: 'Explored',
    didAlone: 'Explored the project',
    to: 'explore',
    toAlone: 'explore the project',
    many: n => `Ran ${n} explorations`,
    active: 'Exploring...',
  },
  bash_execute: {
    did: 'Ran',
    didAlone: 'Ran a command',
    to: 'run',
    toAlone: 'run a command',
    many: n => `Ran ${n} commands`,
    active: 'Running a command...',
  },
  bash_background: {
    did: 'Started',
    didAlone: 'Started a background process',
    to: 'start',
    toAlone: 'start a background process',
    many: n => `Started ${n} background processes`,
    active: 'Starting a background process...',
  },
  bash_output: {
    didAlone: 'Checked background output',
    toAlone: 'check background output',
    many: n => `Checked background output ${n} times`,
    active: `${CHECKING_BACKGROUND_OUTPUT}...`,
  },
  bash_list: {
    didAlone: 'Listed background processes',
    toAlone: 'list background processes',
    many: n => `Listed background processes ${n} times`,
    active: 'Listing background processes...',
  },
  bash_kill: {
    didAlone: 'Stopped a background process',
    toAlone: 'stop a background process',
    many: n => `Stopped ${n} background processes`,
    active: 'Stopping a background process...',
  },
  file_write: {
    did: 'Wrote',
    didAlone: 'Wrote a file',
    to: 'write',
    toAlone: 'write a file',
    many: n => `Wrote ${n} files`,
    active: 'Writing files...',
  },
  file_edit: {
    did: 'Edited',
    didAlone: 'Edited a file',
    to: 'edit',
    toAlone: 'edit a file',
    many: n => `Edited ${n} files`,
    active: 'Editing files...',
  },
  apply_patch: {
    did: 'Patched',
    didAlone: 'Patched files',
    to: 'patch',
    toAlone: 'apply a patch',
    many: n => `Applied ${n} patches`,
    active: 'Patching files...',
  },
  generate_image: {
    didAlone: 'Generated an image',
    toAlone: 'generate an image',
    many: n => `Generated ${n} images`,
    active: 'Generating an image...',
  },
  generate_speech: {
    didAlone: 'Generated speech',
    toAlone: 'generate speech',
    many: n => `Generated speech ${n} times`,
    active: 'Generating speech...',
  },
  generate_sound_effect: {
    didAlone: 'Generated a sound effect',
    toAlone: 'generate a sound effect',
    many: n => `Generated ${n} sound effects`,
    active: 'Generating a sound effect...',
  },
  session_list: {
    didAlone: 'Listed sessions',
    toAlone: 'list sessions',
    many: n => `Listed the sessions ${n} times`,
    active: 'Listing sessions...',
  },
  session_read: {
    didAlone: 'Read another session',
    toAlone: 'read another session',
    many: n => `Read ${n} sessions`,
    active: 'Reading a session...',
  },
  session_spawn: {
    didAlone: 'Suggested a session',
    toAlone: 'start a session',
    many: n => `Suggested ${n} sessions`,
    active: 'Suggesting a session...',
  },
  session_suggestion_update: {
    didAlone: 'Updated a suggested session',
    toAlone: 'update a suggested session',
    many: n => `Updated suggested sessions ${n} times`,
    active: 'Updating a suggested session...',
  },
  session_suggestion_dismiss: {
    didAlone: 'Withdrew a suggested session',
    toAlone: 'withdraw a suggested session',
    many: n => `Withdrew ${n} suggested sessions`,
    active: 'Withdrawing a suggested session...',
  },
  session_send: {
    didAlone: 'Messaged a session',
    toAlone: 'message a session',
    many: n => `Sent ${n} messages to other sessions`,
    active: 'Sending a message...',
  },
  session_archive: {
    didAlone: 'Archived a session',
    toAlone: 'archive a session',
    many: n => `Archived ${n} sessions`,
    active: 'Archiving a session...',
  },
  session_rename: {
    didAlone: 'Renamed a session',
    toAlone: 'rename a session',
    many: n => `Renamed ${n} sessions`,
    active: 'Renaming a session...',
  },
  orchestrator_label: {
    didAlone: 'Set the orchestrator mark',
    toAlone: 'set the orchestrator mark',
    many: n => `Set the orchestrator mark ${n} times`,
    active: 'Setting the orchestrator mark...',
  },
  session_delete: {
    didAlone: 'Deleted a session',
    toAlone: 'delete a session',
    many: n => `Deleted ${n} sessions`,
    active: 'Deleting a session...',
  },
  memory_read: {
    did: 'Read',
    didAlone: 'Read a memory',
    to: 'read',
    toAlone: 'read a memory',
    many: n => `Recalled ${n} memories`,
    active: 'Recalling...',
  },
  memory_write: {
    did: 'Saved',
    didAlone: 'Saved a memory',
    to: 'save',
    toAlone: 'save a memory',
    many: n => `Saved ${n} memories`,
    active: 'Saving a memory...',
  },
  memory_delete: {
    did: 'Forgot',
    didAlone: 'Forgot a memory',
    to: 'forget',
    toAlone: 'forget a memory',
    many: n => `Forgot ${n} memories`,
    active: 'Forgetting a memory...',
  },
  generate_music: {
    didAlone: 'Generated music',
    toAlone: 'generate music',
    many: n => `Generated ${n} tracks`,
    active: 'Generating music...',
  },
  web_search: {
    did: 'Searched the web:',
    didAlone: 'Searched the web',
    to: 'search the web for',
    toAlone: 'search the web',
    many: n => `Searched the web ${n} times`,
    active: 'Searching the web...',
  },
  web_fetch: {
    did: 'Read',
    didAlone: 'Read a web page',
    to: 'read',
    toAlone: 'read a web page',
    many: n => `Read ${n} web pages`,
    active: 'Reading a web page...',
  },
  browser_tabs: {
    didAlone: 'Changed browser tabs',
    toAlone: 'change browser tabs',
    many: n => `Changed browser tabs ${n} times`,
    active: 'Switching tabs...',
  },
  screen_capture: {
    did: 'Captured',
    didAlone: 'Listed open windows',
    to: 'capture',
    toAlone: 'list open windows',
    many: n => `Captured the screen ${n} times`,
    active: 'Capturing the screen...',
  },
  browser_scroll: {
    did: 'Scrolled to',
    didAlone: 'Scrolled the page',
    to: 'scroll to',
    toAlone: 'scroll the page',
    many: n => `Scrolled ${n} times`,
    active: 'Scrolling...',
  },
  generate_video: {
    didAlone: 'Started a video',
    toAlone: 'generate a video',
    many: n => `Started ${n} videos`,
    active: 'Starting a video...',
  },
  production_storyboard: {
    didAlone: 'Wrote the storyboard',
    toAlone: 'write the storyboard',
    many: n => `Wrote the storyboard ${n} times`,
    active: 'Writing the storyboard...',
  },
  production_generate_shot: {
    didAlone: 'Made a shot',
    toAlone: 'make a shot',
    many: n => `Made ${n} shots`,
    active: 'Making shots...',
  },
  production_add_audio: {
    didAlone: 'Added audio',
    toAlone: 'add audio',
    many: n => `Added audio ${n} times`,
    active: 'Adding audio...',
  },
  production_assemble: {
    didAlone: 'Assembled the cut',
    toAlone: 'assemble the cut',
    many: n => `Assembled the cut ${n} times`,
    active: 'Assembling the cut...',
  },
};

/**
 * A tool this build does not know about - today only possible if main and renderer disagree.
 * Named rather than guessed at: inventing prose for an unknown verb is how a label starts lying.
 */
function unknownPhrases(name: string): ToolPhrases {
  return {
    did: `Ran ${name}`,
    didAlone: `Ran ${name}`,
    to: `run ${name}`,
    toAlone: `run ${name}`,
    many: n => `Ran ${name} ${n} times`,
    active: `Running ${name}...`,
  };
}

function phrasesFor(name: string): ToolPhrases {
  return own(PHRASES, name) ?? unknownPhrases(name);
}

/**
 * Server tools, as a web chat synced into this app names them. Keyed by the server's tool names,
 * which overlap this app's own (`web_search`, `file_read`) but read differently: a web step is a
 * finished record, so its row is a sentence about what happened there.
 */
const WEB_PHRASES: Record<string, ToolPhrases> = {
  web_search: {
    didAlone: 'Searched the web',
    toAlone: 'search the web',
    many: n => `Searched the web ${n} times`,
    active: 'Searching the web...',
  },
  image_generation: {
    didAlone: 'Generated an image',
    toAlone: 'generate an image',
    many: n => `Generated ${n} images`,
    active: 'Generating an image...',
  },
  file_read: {
    did: 'Read',
    didAlone: 'Read a file',
    toAlone: 'read a file',
    many: n => `Read ${n} files`,
    active: 'Reading files...',
  },
};

/** `deep_research` -> `Deep research`. */
function webToolName(name: string): string {
  const spaced = name.replace(/_/g, ' ').trim().toLowerCase();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function webPhrasesFor(name: string): ToolPhrases {
  const known = own(WEB_PHRASES, name);
  if (known) return known;
  const spoken = webToolName(name);
  return {
    didAlone: `Used ${spoken}`,
    toAlone: `use ${spoken}`,
    many: n => `Used ${spoken} ${n} times`,
    active: `Using ${spoken}...`,
  };
}

/** A web step's row: its own phrase table, `Could not ...` on a failure, the query quoted. */
function webToolRowLabel(call: ChatToolCall): string {
  const phrases = webPhrasesFor(call.name);
  if (call.status === 'running') return phrases.active;
  if (call.status !== 'done') return `Could not ${phrases.toAlone}`;
  const query = call.input.query;
  if (call.name === 'web_search' && typeof query === 'string' && query.trim()) {
    return `Searched the web for "${shortenArgument(query)}"`;
  }
  const path = call.input.path;
  if (call.name === 'file_read' && typeof path === 'string' && path.trim()) {
    return `Read ${shortenArgument(path.split(/[\\/]/).filter(Boolean).at(-1) ?? path)}`;
  }
  return phrases.didAlone;
}

/**
 * Which argument a search tool is really about.
 *
 * Both take a path AND a pattern, and the generic order below would name the folder - so every
 * search in a session reads as the same row. What was searched FOR is the part that differs.
 */
const ARGUMENT_PRIORITY: Record<string, readonly string[]> = {
  grep_search: ['pattern', 'path'],
  glob_files: ['pattern', 'path'],
  explore: ['question'],
  web_search: ['query'],
  screen_capture: ['target'],
  // The title if it was given one, never the seed prompt: that is a paragraph, and a row
  // showing its first 56 characters names the task less well than "Started a session" does.
  session_spawn: ['title'],
  memory_read: ['name'],
  memory_write: ['name'],
  memory_delete: ['name'],
  mcp_add_server: ['name'],
  mcp_update_server: ['server', 'name'],
  mcp_set_server_enabled: ['server'],
  mcp_reconnect_server: ['server'],
  mcp_remove_server: ['server'],
  set_session_pull_request: ['pull_request'],
};

/**
 * Tools whose named argument is a memory slug, shown with the extension the file has.
 *
 * The row names the FILE - "Read local-dev-server-port.md" - rather than the memory's title,
 * because that is what the folder holds and what the model chose; a title would be a second
 * name for the same thing and would not match what memory_read was called with.
 */
const MEMORY_TOOLS = new Set(['memory_read', 'memory_write', 'memory_delete']);

const DEFAULT_ARGUMENT_PRIORITY: readonly string[] = ['path', 'pattern', 'command', 'prompt', 'text', 'id'];

/** The argument worth showing next to the tool name - almost always what it acted on. */
/** "1.2s" for a call that recorded its start and end; undefined for older sessions. */
export function toolDuration(call: ChatToolCall): string | undefined {
  if (call.startedAt === undefined || call.endedAt === undefined) return undefined;
  const ms = Math.max(0, call.endedAt - call.startedAt);
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

export function summarizeInput(call: ChatToolCall): string {
  const input = call.input ?? {};
  if (call.name === ASK_USER_TOOL_NAME) {
    const parsed = parseQuestions(input.questions);
    return 'questions' in parsed ? parsed.questions.map(entry => entry.question).join(' ') : '';
  }
  // The host, not the URL: what was read is the site, and a query string is not a name.
  if (call.name === WEB_FETCH_TOOL_NAME && typeof input.url === 'string') return hostOf(input.url) || input.url;
  const keys = [...(own(ARGUMENT_PRIORITY, call.name) ?? []), ...DEFAULT_ARGUMENT_PRIORITY];
  for (const key of keys) {
    const value = input[key];
    if (typeof value !== 'string' || value.length === 0) continue;
    return MEMORY_TOOLS.has(call.name) && key === 'name' ? `${value}.md` : value;
  }
  return '';
}

const MAX_ARGUMENT_CHARS = 56;

/**
 * Fit an argument into one quiet line.
 *
 * A path is cut from the FRONT, keeping the last two segments: the tail is what identifies the
 * file, and a row reading "/Users/someone/very/long/checkout/src/..." names nothing at all.
 * Anything else (a command, a pattern) keeps its head, which is where its meaning is.
 */
export function shortenArgument(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length <= MAX_ARGUMENT_CHARS) return flat;

  if (flat.includes('/') && !flat.includes(' ')) {
    const segments = flat.split('/').filter(Boolean);
    const tail = segments.slice(-2).join('/');
    if (tail.length <= MAX_ARGUMENT_CHARS) return `.../${tail}`;
  }
  return `${flat.slice(0, MAX_ARGUMENT_CHARS - 3)}...`;
}

/**
 * One call, as its collapsed row reads.
 *
 * A failure and a refusal get the infinitive: "Ran echo x" on a command the user declined says
 * the opposite of what happened, and a row that misreports the one thing it is there to report
 * is worse than no row.
 */
export function toolRowLabel(call: ChatToolCall): string {
  if (isWebToolCallId(call.id)) return webToolRowLabel(call);
  const phrases = phrasesFor(call.name);
  const argument = shortenArgument(summarizeInput(call));

  if (isModelRequestRefusal(call)) {
    const requested = call.input.requested_model_id;
    return `Not started: model ${typeof requested === 'string' ? shortenArgument(requested) : 'request'} is not allowed`;
  }

  if (call.status === 'error' || call.status === 'denied') {
    const attempt = phrases.to && argument ? `${phrases.to} ${argument}` : phrases.toAlone;
    return call.status === 'denied' ? `Did not ${attempt}` : `Failed to ${attempt}`;
  }

  // Not the past tense either: the command did not finish here, it is still going in the task
  // panel, so "Ran x" would report an outcome this row never saw.
  if (call.status === 'moved') {
    return argument ? `Moved ${argument} to the background` : 'Moved a command to the background';
  }

  if (call.name === REQUEST_DIRECTORY_TOOL_NAME && call.status === 'done') {
    const outcome = parseDirectoryOutcome(call.input.outcome);
    if (outcome?.status === 'granted') {
      return argument ? grantedRowLabel(argument, outcome.linked) : 'Added a folder';
    }
    if (outcome?.status === 'already') return argument ? `Already shared ${argument}` : 'Folder already shared';
    if (outcome?.status === 'readable') return argument ? `Already readable ${argument}` : 'Folder already readable';
  }

  // The first question and, for a single one, what the user said: the row is the record.
  if (call.name === ASK_USER_TOOL_NAME && call.status === 'done') {
    const parsed = parseQuestions(call.input.questions);
    const outcome = parseOutcome(call.input.outcome);
    if ('questions' in parsed) {
      const head = `Asked: ${shortenArgument(parsed.questions[0].question)}`;
      if (outcome?.status === 'answered' && parsed.questions.length === 1) {
        const answer = outcome.answers[0];
        const said = [...(answer?.selected ?? []), ...(answer?.other ? [answer.other] : [])].join(', ');
        return `${head} - ${shortenArgument(said || 'no answer')}`;
      }
      if (outcome?.status === 'skipped') return `${head} - skipped`;
      if (outcome?.status === 'cancelled') return `${head} - cancelled`;
      return head;
    }
  }

  // Only on a call that succeeded: the tool writes it in the past tense as the thing it did, so
  // on a failure it would say the opposite of what happened. The failure paths above run first.
  if (call.label) return shortenArgument(call.label);

  return phrases.did && argument ? `${phrases.did} ${argument}` : phrases.didAlone;
}

/**
 * A spawn refused only because the agent asked for a model the user has not allowed. Nothing
 * started and the agent is told to retry without it, so the row is muted rather than a failure.
 */
export function isModelRequestRefusal(call: ChatToolCall): boolean {
  return call.name === 'session_spawn' && call.status === 'error' && !!call.error?.startsWith(MODEL_REQUEST_REFUSED);
}

/** The status a row is drawn with; see isModelRequestRefusal. */
export function displayStatus(call: ChatToolCall): ChatToolStatus {
  return isModelRequestRefusal(call) ? 'done' : call.status;
}

/** Lines added and removed by the writes in a group, once there has been at least one. */
export interface DiffTotals {
  added: number;
  removed: number;
}

export interface ToolCallGroup {
  /** The first call's id - stable across the re-renders that settle the rest of the group. */
  id: string;
  calls: ChatToolCall[];
  label: string;
  /**
   * Beside `label` rather than inside it, because the label is what gets ellipsized: a run of
   * four clauses is longer than the row, and "+9 -2" at the end of it would be the first thing
   * to disappear and the last thing a reader wants to lose.
   */
  diffstat?: DiffTotals;
  status: ChatToolStatus;
}

/**
 * Rank used to pick the one status a collapsed group shows.
 *
 * 'awaiting-approval' outranks everything for the same reason it does in the sidebar: it is the
 * only state where the turn is waiting on the user. A failure outranks the successes beside it,
 * so a group never reads as fine because most of it was.
 */
const STATUS_RANK: Record<ChatToolStatus, number> = {
  'awaiting-approval': 6,
  error: 5,
  denied: 4,
  running: 3,
  // Under 'running', which is the point: a group holding one moved command and one still in the
  // foreground is a group that is still waiting on something.
  moved: 2,
  done: 1,
};

function groupStatus(calls: readonly ChatToolCall[]): ChatToolStatus {
  return calls.reduce<ChatToolStatus>(
    (worst, call) => (STATUS_RANK[displayStatus(call)] > STATUS_RANK[worst] ? displayStatus(call) : worst),
    'done'
  );
}

/** One stretch of a group that the phrase table can speak about in a single clause. */
interface ToolSegment {
  name: string;
  calls: ChatToolCall[];
}

/**
 * Whether a call may share a clause with its neighbours.
 *
 * A failure, a refusal and a call still at the gate never do. The `many` phrases are past-tense
 * counts - "Read 3 files" - so folding a failed read into one reports it as having happened,
 * which is the one thing a row must never do. Alone, each of those gets `toolRowLabel`, which
 * has the infinitive forms for exactly this.
 */
function sharesAClause(call: ChatToolCall): boolean {
  return call.status === 'done' || call.status === 'running';
}

/** Consecutive calls to one tool that read the same way, in the order the model made them. */
function toSegments(calls: readonly ChatToolCall[]): ToolSegment[] {
  const segments: ToolSegment[] = [];

  for (const call of calls) {
    const open = segments[segments.length - 1];
    const previous = open?.calls[open.calls.length - 1];
    const mergeable =
      open !== undefined &&
      previous !== undefined &&
      open.name === call.name &&
      ((sharesAClause(call) && sharesAClause(previous)) ||
        (isModelRequestRefusal(call) && isModelRequestRefusal(previous)));

    if (mergeable) open.calls.push(call);
    else segments.push({ name: call.name, calls: [call] });
  }

  return segments;
}

function segmentLabel(segment: ToolSegment): string {
  if (segment.calls.length === 1) return toolRowLabel(segment.calls[0]);
  if (isModelRequestRefusal(segment.calls[0])) {
    const asked = new Set(segment.calls.map(call => call.input.requested_model_id));
    return asked.size === 1
      ? `${toolRowLabel(segment.calls[0])} (${segment.calls.length} requests)`
      : `Not started: ${segment.calls.length} model requests were not allowed`;
  }
  const phrases = isWebToolCallId(segment.calls[0].id) ? webPhrasesFor(segment.name) : phrasesFor(segment.name);
  return phrases.many(segment.calls.length);
}

/**
 * Second and later clauses read as a list rather than as sentences of their own: "Ran 7
 * commands, edited ChatService.ts". Only the first character moves - what follows it is a path,
 * a command or a tool's own name, and none of those are this function's to recase.
 */
function continueSentence(text: string): string {
  return text.charAt(0).toLowerCase() + text.slice(1);
}

/**
 * What a set of calls changed, over the writes in it that LANDED.
 *
 * Undefined when none of them changed a file - which is also what a transcript written before
 * tool calls recorded their diffs gives, so those rows read exactly as they always did.
 */
export function diffTotals(calls: readonly ChatToolCall[]): DiffTotals | undefined {
  let added = 0;
  let removed = 0;
  let wrote = false;

  for (const call of calls) {
    for (const diff of call.diffs ?? (call.diff ? [call.diff] : [])) {
      wrote = true;
      added += diff.added;
      removed += diff.removed;
    }
  }

  return wrote ? { added, removed } : undefined;
}

/**
 * How many clauses one row may carry.
 *
 * The label has to name every call under it - a row that says less than it hides is not a
 * summary, it is a lid - so a group holds no more parts than its label can spell out. Four is
 * where the line stops reading as a sentence and starts reading as a list nobody finishes.
 */
const MAX_SEGMENTS = 4;

/**
 * Collapse a consecutive run of tool calls into one row apiece.
 *
 * Only CONSECUTIVE calls merge, across tools as well as within one: the order is what the model
 * did, and the row reads as the list of what it did in that order - "Ran 7 commands, edited
 * ChatService.ts +9 -2". Every word of that still comes from the phrase table; composing is
 * joining its clauses with commas, never writing new prose for them.
 *
 * Where a group STOPS, because an unbounded one would fold a two-hundred-round turn into a
 * single line and call that progress:
 *  - at a round boundary, which costs nothing here: the thread already draws one ToolCallList
 *    per round (MessageThread, over replyRounds.roundsOf), so a run never reaches this function
 *    spanning two. Prose between rounds is the narrative's own break and not ours to cross;
 *  - either side of a call waiting at the approval gate, which blocks the turn and must never
 *    be hidden inside a count - and the calls around it have already been answered, which is a
 *    different thing to say about them;
 *  - at MAX_SEGMENTS clauses, so the label never runs out of room to name what it covers.
 */
export function groupToolCalls(calls: readonly ChatToolCall[]): ToolCallGroup[] {
  const groups: ToolCallGroup[] = [];
  let pending: ToolSegment[] = [];

  const flush = () => {
    if (pending.length === 0) return;
    const members = pending.flatMap(segment => segment.calls);
    const clauses = pending.map((segment, index) =>
      index === 0 ? segmentLabel(segment) : continueSentence(segmentLabel(segment))
    );
    const totals = diffTotals(members);
    groups.push({
      id: members[0].id,
      calls: members,
      label: clauses.join(', '),
      ...(totals ? { diffstat: totals } : {}),
      status: groupStatus(members),
    });
    pending = [];
  };

  for (const segment of toSegments(calls)) {
    if (segment.calls[0].status === 'awaiting-approval') {
      flush();
      pending = [segment];
      flush();
      continue;
    }
    if (pending.length === MAX_SEGMENTS) flush();
    pending.push(segment);
  }
  flush();

  return groups;
}

/** Present tense for the status line, when one tool is the thing being waited on. */
export function activePhrase(name: string): string {
  return phrasesFor(name).active;
}

/** Whether the row's label wraps instead of cutting at one line: a grant that names its linked locations. */
export function rowLabelWraps(call: ChatToolCall): boolean {
  if (call.name !== REQUEST_DIRECTORY_TOOL_NAME || call.status !== 'done') return false;
  const outcome = parseDirectoryOutcome(call.input.outcome);
  return outcome?.status === 'granted' && (outcome.linked?.length ?? 0) > 0;
}
