import type { ChatSessionSummary } from './chat';

/**
 * The `request_directory` tool, as both processes see it. Main owns the grant; the renderer only
 * draws the card and reads the settled outcome back out of the call's input.
 */
export const REQUEST_DIRECTORY_TOOL_NAME = 'request_directory';

/**
 * What became of a request. 'already' never showed a card: the folder was inside a root before
 * the call. 'readable' never showed one either: the folder was inside a read-only root (an installed
 * skill folder, or where a link in a shared folder or skill points), so it is read but not written.
 * 'cancelled' is a stop, an interrupt or a new message closing the card unanswered.
 */
export type DirectoryRequestOutcome =
  /** `linked`: the places links directly inside the folder point at, which it also reads (home shown as `~`). */
  | { status: 'granted'; linked?: string[] }
  | { status: 'already' }
  | { status: 'readable' }
  | { status: 'declined' }
  | { status: 'cancelled' };

export function parseDirectoryOutcome(value: unknown): DirectoryRequestOutcome | null {
  const status = (value as { status?: unknown } | null)?.status;
  if (status === 'granted') {
    const linked = (value as { linked?: unknown }).linked;
    const paths = Array.isArray(linked) ? linked.filter((path): path is string => typeof path === 'string') : [];
    return paths.length > 0 ? { status, linked: paths } : { status };
  }
  return status === 'already' || status === 'readable' || status === 'declined' || status === 'cancelled'
    ? { status }
    : null;
}

/** How many linked locations a grant row names before it says "and N more". */
export const LINKED_LOCATIONS_SHOWN = 3;

/** The grant row's text for `folder`, per the copy for 0, 1, 2 to 3, and 4 or more linked locations. */
export function grantedRowLabel(folder: string, linked: readonly string[] | undefined): string {
  const paths = [...(linked ?? [])].sort();
  if (paths.length === 0) return `Added ${folder}`;
  if (paths.length === 1) return `Added ${folder} (also reads 1 linked location: ${paths[0]})`;
  const shown = paths.slice(0, LINKED_LOCATIONS_SHOWN).join(', ');
  const more = paths.length > LINKED_LOCATIONS_SHOWN ? `, and ${paths.length - LINKED_LOCATIONS_SHOWN} more` : '';
  return `Added ${folder} (also reads ${paths.length} linked locations: ${shown}${more})`;
}

/**
 * What a user-driven share (the chip's picker or `/add-dir`) came to. `path` is the real path,
 * which can differ from what was typed. 'cancelled' is a dismissed picker, not an error.
 */
export type ShareDirectoryResult =
  | { status: 'added'; path: string; session: ChatSessionSummary; warning?: string }
  | { status: 'already'; path: string }
  | { status: 'refused'; error: string }
  | { status: 'cancelled' };

/**
 * What the `request_directory` tool returns to the model, and so what the row's expanded detail shows,
 * for a folder the user added. `linked` is listed alphabetically, one path per line, as the row label names them.
 */
export function grantedResultText(path: string, linked: readonly string[] | undefined): string {
  const paths = [...(linked ?? [])].sort();
  return (
    `The user added ${path} to this conversation. Your file tools can now read and change files ` +
    'in it, for the rest of this conversation, and they are offered from your next call on: this ' +
    'replaces anything said earlier about having no file access. Continue with the task.' +
    (paths.length > 0
      ? ' Links directly inside it also let you READ (never write) the places listed below.' +
        `\n\nReads, never writes:\n${paths.map(place => `  ${place}`).join('\n')}`
      : '')
  );
}
