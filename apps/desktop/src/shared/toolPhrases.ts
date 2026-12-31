import { own } from './ownKeys';

export const CHECKING_BACKGROUND_OUTPUT = 'Checking background output';

/**
 * How each tool is spoken about in the transcript.
 *
 * The rows read as prose ("Ran 3 commands"), but every word of them comes from this table plus
 * the call's own argument - no model round trip writes a summary, because a request and its
 * latency per tool call would be a high price for a label.
 */
export interface ToolPhrases {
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
  /** Present tense prefixing the argument, for scene activity text: "Running" + "pnpm test". */
  doing?: string;
}

const PHRASES: Record<string, ToolPhrases> = {
  file_read: {
    did: 'Read',
    doing: 'Reading',
    didAlone: 'Read a file',
    to: 'read',
    toAlone: 'read a file',
    many: n => `Read ${n} files`,
    active: 'Reading files...',
  },
  glob_files: {
    did: 'Searched for',
    doing: 'Searching for',
    didAlone: 'Searched for files',
    to: 'search for',
    toAlone: 'search for files',
    many: n => `Ran ${n} file searches`,
    active: 'Searching for files...',
  },
  grep_search: {
    did: 'Searched for',
    doing: 'Searching for',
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
    doing: 'Exploring',
    didAlone: 'Explored the project',
    to: 'explore',
    toAlone: 'explore the project',
    many: n => `Ran ${n} explorations`,
    active: 'Exploring...',
  },
  bash_execute: {
    did: 'Ran',
    doing: 'Running',
    didAlone: 'Ran a command',
    to: 'run',
    toAlone: 'run a command',
    many: n => `Ran ${n} commands`,
    active: 'Running a command...',
  },
  bash_background: {
    did: 'Started',
    doing: 'Starting in the background:',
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
    doing: 'Writing',
    didAlone: 'Wrote a file',
    to: 'write',
    toAlone: 'write a file',
    many: n => `Wrote ${n} files`,
    active: 'Writing files...',
  },
  file_edit: {
    did: 'Edited',
    doing: 'Editing',
    didAlone: 'Edited a file',
    to: 'edit',
    toAlone: 'edit a file',
    many: n => `Edited ${n} files`,
    active: 'Editing files...',
  },
  apply_patch: {
    did: 'Patched',
    doing: 'Patching',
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
    doing: 'Reading',
    didAlone: 'Read a memory',
    to: 'read',
    toAlone: 'read a memory',
    many: n => `Recalled ${n} memories`,
    active: 'Recalling...',
  },
  memory_write: {
    did: 'Saved',
    doing: 'Saving',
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
  search_messages: {
    did: 'Searched Slack:',
    doing: 'Searching Slack:',
    didAlone: 'Searched Slack',
    to: 'search Slack for',
    toAlone: 'search Slack',
    many: n => `Searched Slack ${n} times`,
    active: 'Searching Slack...',
  },
  read_message: {
    didAlone: 'Read a Slack message',
    toAlone: 'read a Slack message',
    many: n => `Read ${n} Slack messages`,
    active: 'Reading a Slack message...',
  },
  read_thread: {
    didAlone: 'Read a Slack thread',
    toAlone: 'read a Slack thread',
    many: n => `Read ${n} Slack threads`,
    active: 'Reading a Slack thread...',
  },
  find_user: {
    did: 'Looked up in Slack:',
    doing: 'Looking up in Slack:',
    didAlone: 'Looked up a person in Slack',
    to: 'look up in Slack',
    toAlone: 'look up a person in Slack',
    many: n => `Looked up ${n} people in Slack`,
    active: 'Looking up a person in Slack...',
  },
  web_search: {
    did: 'Searched the web:',
    doing: 'Searching the web:',
    didAlone: 'Searched the web',
    to: 'search the web for',
    toAlone: 'search the web',
    many: n => `Searched the web ${n} times`,
    active: 'Searching the web...',
  },
  list_artifacts: {
    did: 'Looked through artifacts for',
    doing: 'Looking through artifacts for',
    didAlone: 'Listed your artifacts',
    to: 'look through your artifacts for',
    toAlone: 'list your artifacts',
    many: n => `Listed artifacts ${n} times`,
    active: 'Listing artifacts...',
  },
  get_artifact: {
    didAlone: 'Read an artifact',
    toAlone: 'read an artifact',
    many: n => `Read ${n} artifacts`,
    active: 'Reading an artifact...',
  },
  list_lakes: {
    didAlone: 'Listed your data lakes',
    toAlone: 'list your data lakes',
    many: n => `Listed data lakes ${n} times`,
    active: 'Listing data lakes...',
  },
  search_lakes: {
    did: 'Searched data lakes:',
    doing: 'Searching data lakes:',
    didAlone: 'Searched data lakes',
    to: 'search data lakes for',
    toAlone: 'search data lakes',
    many: n => `Searched data lakes ${n} times`,
    active: 'Searching data lakes...',
  },
  list_files: {
    did: 'Looked through Files for',
    doing: 'Looking through Files for',
    didAlone: 'Listed your Files',
    to: 'look through your Files for',
    toAlone: 'list your Files',
    many: n => `Listed Files ${n} times`,
    active: 'Listing Files...',
  },
  get_file: {
    didAlone: 'Looked up a file in Files',
    toAlone: 'look up a file in Files',
    many: n => `Looked up ${n} files in Files`,
    active: 'Looking up a file...',
  },
  read_file: {
    didAlone: 'Read a file from Files',
    toAlone: 'read a file from Files',
    many: n => `Read ${n} files from Files`,
    active: 'Reading a file from Files...',
  },
  web_fetch: {
    did: 'Read',
    doing: 'Reading',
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
  studio_project: {
    didAlone: 'Studied the project',
    toAlone: 'study the project',
    many: n => `Studied the project ${n} times`,
    active: 'Studying the project...',
  },
  studio_look: {
    didAlone: 'Looked at project art',
    toAlone: 'look at project art',
    many: n => `Looked at project art ${n} times`,
    active: 'Looking at project art...',
  },
  studio_style: {
    didAlone: 'Studied the template',
    toAlone: 'study the template',
    many: n => `Studied the template ${n} times`,
    active: 'Studying the template...',
  },
  studio_template_shots: {
    didAlone: 'Filled the template',
    toAlone: 'fill the template',
    many: n => `Filled the template ${n} times`,
    active: 'Filling the template...',
  },
  studio_scene: {
    didAlone: 'Wrote a scene',
    toAlone: 'write a scene',
    many: n => `Wrote ${n} scenes`,
    active: 'Writing a scene...',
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
  browser_navigate: {
    did: 'Opened',
    doing: 'Opening',
    didAlone: 'Opened a page',
    to: 'open',
    toAlone: 'open a page',
    many: n => `Opened ${n} pages`,
    active: 'Opening a page...',
  },
  browser_snapshot: {
    didAlone: 'Read the page',
    toAlone: 'read the page',
    many: n => `Read the page ${n} times`,
    active: 'Reading the page...',
  },
  browser_click: {
    didAlone: 'Clicked in the browser',
    toAlone: 'click in the browser',
    many: n => `Clicked ${n} times in the browser`,
    active: 'Clicking in the browser...',
  },
  browser_type: {
    didAlone: 'Typed in the browser',
    toAlone: 'type in the browser',
    many: n => `Typed in the browser ${n} times`,
    active: 'Typing in the browser...',
  },
  browser_upload: {
    didAlone: 'Uploaded a file',
    toAlone: 'upload a file',
    many: n => `Uploaded files ${n} times`,
    active: 'Uploading a file...',
  },
  browser_press: {
    didAlone: 'Pressed a key in the browser',
    toAlone: 'press a key in the browser',
    many: n => `Pressed ${n} keys in the browser`,
    active: 'Pressing a key...',
  },
  browser_back: {
    didAlone: 'Went back a page',
    toAlone: 'go back a page',
    many: n => `Went back ${n} pages`,
    active: 'Going back...',
  },
  browser_screenshot: {
    didAlone: 'Took a screenshot',
    toAlone: 'take a screenshot',
    many: n => `Took ${n} screenshots`,
    active: 'Taking a screenshot...',
  },
  browser_evaluate: {
    didAlone: 'Ran a script in the page',
    toAlone: 'run a script in the page',
    many: n => `Ran ${n} scripts in the page`,
    active: 'Running a script in the page...',
  },
  app_launch: {
    didAlone: 'Launched an app',
    toAlone: 'launch an app',
    many: n => `Launched ${n} apps`,
    active: 'Launching an app...',
  },
  app_snapshot: {
    didAlone: 'Read the app window',
    toAlone: 'read the app window',
    many: n => `Read the app window ${n} times`,
    active: 'Reading the app window...',
  },
  app_click: {
    didAlone: 'Clicked in the app',
    toAlone: 'click in the app',
    many: n => `Clicked ${n} times in the app`,
    active: 'Clicking in the app...',
  },
  app_type: {
    didAlone: 'Typed in the app',
    toAlone: 'type in the app',
    many: n => `Typed in the app ${n} times`,
    active: 'Typing in the app...',
  },
  app_press: {
    didAlone: 'Pressed a key in the app',
    toAlone: 'press a key in the app',
    many: n => `Pressed ${n} keys in the app`,
    active: 'Pressing a key...',
  },
  app_scroll: {
    didAlone: 'Scrolled the app',
    toAlone: 'scroll the app',
    many: n => `Scrolled the app ${n} times`,
    active: 'Scrolling...',
  },
  app_screenshot: {
    didAlone: 'Took a screenshot of the app',
    toAlone: 'take a screenshot of the app',
    many: n => `Took ${n} screenshots of the app`,
    active: 'Taking a screenshot...',
  },
  app_close: {
    didAlone: 'Closed the app',
    toAlone: 'close the app',
    many: n => `Closed ${n} apps`,
    active: 'Closing the app...',
  },
  simulator_devices: {
    didAlone: 'Listed simulators',
    toAlone: 'list simulators',
    many: n => `Listed simulators ${n} times`,
    active: 'Listing simulators...',
  },
  simulator_boot: {
    didAlone: 'Booted a simulator',
    toAlone: 'boot a simulator',
    many: n => `Booted ${n} simulators`,
    active: 'Booting a simulator...',
  },
  simulator_build: {
    didAlone: 'Built the app for the simulator',
    toAlone: 'build the app for the simulator',
    many: n => `Built the app ${n} times`,
    active: 'Building the app...',
  },
  simulator_launch: {
    didAlone: 'Launched the app in the simulator',
    toAlone: 'launch the app in the simulator',
    many: n => `Launched the app ${n} times`,
    active: 'Launching the app...',
  },
  simulator_screenshot: {
    didAlone: 'Took a simulator screenshot',
    toAlone: 'take a simulator screenshot',
    many: n => `Took ${n} simulator screenshots`,
    active: 'Taking a screenshot...',
  },
  simulator_input: {
    didAlone: 'Used the simulator',
    toAlone: 'use the simulator',
    many: n => `Used the simulator ${n} times`,
    active: 'Using the simulator...',
  },
  simulator_open_url: {
    didAlone: 'Opened a link in the simulator',
    toAlone: 'open a link in the simulator',
    many: n => `Opened ${n} links in the simulator`,
    active: 'Opening a link...',
  },
  simulator_appearance: {
    didAlone: 'Changed the simulator appearance',
    toAlone: 'change the simulator appearance',
    many: n => `Changed the simulator appearance ${n} times`,
    active: 'Changing the appearance...',
  },
  simulator_rotate: {
    didAlone: 'Rotated the simulator',
    toAlone: 'rotate the simulator',
    many: n => `Rotated the simulator ${n} times`,
    active: 'Rotating the simulator...',
  },
  simulator_view: {
    didAlone: 'Changed the simulator view',
    toAlone: 'change the simulator view',
    many: n => `Changed the simulator view ${n} times`,
    active: 'Changing the simulator view...',
  },
  model_view: {
    did: 'Built',
    doing: 'Building',
    didAlone: 'Built a 3D model',
    to: 'build',
    toAlone: 'build a 3D model',
    many: n => `Built the model ${n} times`,
    active: 'Building the model...',
  },
  model_screenshot: {
    didAlone: 'Rendered the 3D model',
    toAlone: 'render the 3D model',
    many: n => `Rendered the model ${n} times`,
    active: 'Rendering the model...',
  },
  model_record: {
    didAlone: 'Recorded a turntable video',
    toAlone: 'record a turntable video',
    many: n => `Recorded ${n} turntable videos`,
    active: 'Recording a video...',
  },
  model_versions: {
    didAlone: 'Looked at model versions',
    toAlone: 'look at model versions',
    many: n => `Looked at model versions ${n} times`,
    active: 'Reading model versions...',
  },
  save_generated_image: {
    did: 'Saved',
    doing: 'Saving',
    didAlone: 'Saved an image',
    to: 'save',
    toAlone: 'save an image',
    many: n => `Saved ${n} images`,
    active: 'Saving an image...',
  },
  quest_complete: {
    didAlone: 'Marked the job finished',
    toAlone: 'mark the job finished',
    many: n => `Marked the job finished ${n} times`,
    active: 'Finishing the job...',
  },
  task_report: {
    didAlone: 'Reported on the task',
    toAlone: 'report on the task',
    many: n => `Reported on the task ${n} times`,
    active: 'Reporting on the task...',
  },
  task_assess: {
    didAlone: 'Reviewed a task',
    toAlone: 'review a task',
    many: n => `Reviewed ${n} tasks`,
    active: 'Reviewing a task...',
  },
  loop: {
    didAlone: 'Updated the loop',
    toAlone: 'update the loop',
    many: n => `Updated the loop ${n} times`,
    active: 'Updating the loop...',
  },
  skill: {
    did: 'Used the {} skill',
    doing: 'Using the {} skill',
    didAlone: 'Used a skill',
    to: 'use the {} skill',
    toAlone: 'use a skill',
    many: n => `Used ${n} skills`,
    active: 'Using a skill...',
  },
  ToolSearch: {
    didAlone: 'Loaded tools',
    toAlone: 'load tools',
    many: n => `Loaded tools ${n} times`,
    active: 'Loading tools...',
  },
  Task: {
    did: 'Started an agent:',
    doing: 'Running an agent:',
    didAlone: 'Started an agent',
    to: 'start an agent:',
    toAlone: 'start an agent',
    many: n => `Started ${n} agents`,
    active: 'Running an agent...',
  },
  ExitPlanMode: {
    didAlone: 'Presented a plan',
    toAlone: 'present a plan',
    many: n => `Presented a plan ${n} times`,
    active: 'Presenting a plan...',
  },
  NotebookEdit: {
    didAlone: 'Edited a notebook',
    toAlone: 'edit a notebook',
    many: n => `Edited ${n} notebooks`,
    active: 'Editing a notebook...',
  },
  view_image: {
    didAlone: 'Looked at an image',
    toAlone: 'look at an image',
    many: n => `Looked at ${n} images`,
    active: 'Looking at an image...',
  },
  write_stdin: {
    didAlone: 'Sent input to a command',
    toAlone: 'send input to a command',
    many: n => `Sent input to a command ${n} times`,
    active: 'Sending input...',
  },
};

const SHELL_TOOLS: ReadonlySet<string> = new Set(['bash_execute', 'bash_background']);

export const isShellTool = (name: string): boolean => SHELL_TOOLS.has(name);

const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** `some_tool` or `someTool` -> `some tool`. */
function words(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

const MCP_PREFIX = 'mcp__';

/**
 * Server and tool of an MCP tool name. The app builds `mcp__<server>_<tool>` and Claude Code imports
 * keep `mcp__<server>__<tool>`; a server slug may hold `_` itself, so the first one is a best guess.
 */
function mcpParts(name: string): { server: string; tool: string } | undefined {
  if (!name.startsWith(MCP_PREFIX)) return undefined;
  const rest = name.slice(MCP_PREFIX.length);
  const double = rest.indexOf('__');
  const split = double > 0 ? double : rest.indexOf('_');
  if (split <= 0) return { server: capitalize(words(rest)), tool: '' };
  const tool = words(rest.slice(split + (double > 0 ? 2 : 1)));
  return { server: capitalize(words(rest.slice(0, split))), tool };
}

function namedPhrases(spoken: string, takesArgument: boolean): ToolPhrases {
  return {
    ...(takesArgument ? { did: `Used ${spoken}:`, doing: `Using ${spoken}:`, to: `use ${spoken}:` } : {}),
    didAlone: `Used ${spoken}`,
    toAlone: `use ${spoken}`,
    many: n => `Used ${spoken} ${n} times`,
    active: `Using ${spoken}...`,
  };
}

/**
 * The phrases for any tool name. One this build has no entry for (an MCP tool, or main and renderer
 * disagreeing) is spoken by its name in words, never as the raw identifier.
 */
export function phrasesFor(name: string): ToolPhrases {
  const known = own(PHRASES, name);
  if (known) return known;
  const mcp = mcpParts(name);
  if (mcp) return namedPhrases(mcp.tool ? `${mcp.server}: ${mcp.tool}` : mcp.server, false);
  return namedPhrases(words(name) || 'a tool', true);
}

/** A phrase with its argument: appended, or put in place of `{}` ("Used the {} skill"). */
export function withArgument(phrase: string, argument: string): string {
  return phrase.includes('{}') ? phrase.replace('{}', () => argument) : `${phrase} ${argument}`;
}

const LEADING_CD = /^cd\s+("[^"]*"|'[^']*'|\S+)\s*(&&|;)\s*/;
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=\S*$/;
const SUBCOMMAND = /^[A-Za-z][\w:.-]*$/;

/**
 * A shell command as a label names it: the program and its subcommand, without a leading `cd ... &&`
 * or env assignments ("pnpm test"). Display only: an approval must always show the command whole.
 */
export function cleanCommand(command: string): string {
  let rest = command.replace(/\s+/g, ' ').trim();
  for (let cd = LEADING_CD.exec(rest); cd; cd = LEADING_CD.exec(rest)) rest = rest.slice(cd[0].length);
  const tokens = rest.split(' ');
  while (tokens.length > 1 && ENV_ASSIGNMENT.test(tokens[0])) tokens.shift();
  const program = tokens[0].split('/').pop() ?? '';
  if (!program) return '';
  const sub = tokens[1];
  return sub && SUBCOMMAND.test(sub) ? `${program} ${sub}` : program;
}

/** An agent's current tool in the present tense, for scene bubbles and "Now" text: "Running pnpm test". */
export function activityPhrase(tool: string, detail: string): string {
  const phrases = phrasesFor(tool);
  const argument = isShellTool(tool) ? cleanCommand(detail) : detail.trim();
  return phrases.doing && argument ? withArgument(phrases.doing, argument) : phrases.active.replace(/\.\.\.$/, '');
}

/** A tool the model is still writing the call for: "Preparing to run a command". */
export function preparingPhrase(tool: string | undefined): string {
  return tool ? `Preparing to ${phrasesFor(tool).toAlone}` : 'Preparing a tool';
}

/**
 * A call at the approval gate as an infinitive, with its detail WHOLE since the user consents to it:
 * "run pnpm test --filter api".
 */
export function requestText(tool: string, detail: string): string {
  const phrases = phrasesFor(tool);
  const argument = detail.trim().replace(/^\$\s+/, '');
  if (!argument) return phrases.toAlone;
  return phrases.to ? withArgument(phrases.to, argument) : `${phrases.toAlone}: ${argument}`;
}

const ASK_FAMILIES: ReadonlyArray<readonly [RegExp, string]> = [
  [/^browser_/, 'use the browser'],
  [/^app_/, 'use an app'],
  [/^simulator_/, 'use the simulator'],
  [/^model_/, 'work on a 3D model'],
];

/** What an agent at the approval gate wants, under its name: "wants to run a command". */
export function askPhrase(tool: string): string {
  if (tool === 'bash_background') return 'wants to start a command in the background';
  if (isShellTool(tool)) return 'wants to run a command';
  const family = ASK_FAMILIES.find(([pattern]) => pattern.test(tool));
  return `wants to ${family ? family[1] : phrasesFor(tool).toAlone}`;
}

/** {@link requestText} as a sentence: "Run pnpm test --filter api". */
export function requestPhrase(tool: string, detail: string): string {
  return capitalize(requestText(tool, detail));
}

const LOCAL_PATH = /^(~|\.{0,2})\//;

/**
 * A parked call in short, for an OS notification: "Run: Lists the changed files", "Run python3".
 * Never for anything the user approves from; those show the request whole ({@link requestPhrase}).
 */
export function noticePhrase(tool: string, input: Readonly<Record<string, unknown>>, detail: string): string {
  if (isShellTool(tool)) {
    const description = typeof input.description === 'string' ? input.description.trim() : '';
    const verb = tool === 'bash_background' ? 'Start in the background' : 'Run';
    if (description) return `${verb}: ${description}`;
    const command = typeof input.command === 'string' ? input.command : detail;
    return requestPhrase(tool, cleanCommand(command.replace(/^\$\s+/, '')));
  }
  const argument = detail.trim();
  return requestPhrase(
    tool,
    LOCAL_PATH.test(argument) ? (argument.split('/').filter(Boolean).pop() ?? argument) : argument
  );
}
