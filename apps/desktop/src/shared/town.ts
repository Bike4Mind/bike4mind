import { z } from 'zod';
import type { AgentState } from './agentState';

/**
 * Town, an optional place whose page is a bundle the signed-in server publishes. The page runs in a
 * sealed frame on its own scheme and reaches the account only by messages: the renderer checks who
 * sent one, and main decides what it may do (main/town). The page receives a limited account and
 * session snapshot. Sign-in credentials stay in main.
 */

/** The page contract this app speaks. A bundle built for another one is not opened. */
export const TOWN_CONTRACT = 1;

export const TOWN_SCHEME = 'b4m-town';

export const TOWN_MAX_SESSIONS = 60;
export const TOWN_MAX_CHATS = 40;
export const TOWN_MAX_ARTIFACTS = 40;

/** Realtime frames whose action starts with this reach the page; every other one is dropped in main. */
export const TOWN_LIVE_ACTION_PREFIX = 'tavern_';

export const townMethodSchema = z.enum(['GET', 'POST', 'PATCH', 'PUT', 'DELETE']);
export type TownMethod = z.infer<typeof townMethodSchema>;

export const townRequestSchema = z
  .object({ method: townMethodSchema, path: z.string().min(1).max(4096), body: z.unknown().optional() })
  .strict();

export interface TownResponse {
  ok: boolean;
  /** The server's status, or the one main refused the request with. 0 when no server answered. */
  status: number;
  data?: unknown;
  error?: string;
}

/** A GitHub login: groups of letters and digits joined by single hyphens, and a managed account's `_suffix`. */
export const townLoginSchema = z
  .string()
  .max(39)
  .regex(/^[a-z\d]+(?:-[a-z\d]+)*(?:_[a-z\d]+)?$/i);

/** An email address from its `@`, plain or percent-encoded. A host without a dot counts only as `localhost` or in `<>`. */
const EMAIL_HOST =
  /(?:@|%40)(?:(?:[\p{L}\p{N}_-]{1,63}\.){1,8}\p{L}[\p{L}\p{N}-]{1,62}|localhost(?![\p{L}\p{N}_-])|[\p{L}\p{N}_-]{1,63}(?=>))/giu;
const BEFORE_NAME = /[\s@<>()"',;:]/;
/** An encoded address stands in a link, whose other parts stay. */
const BEFORE_ENCODED_NAME = /[\s@<>()"',;:/?#&=]/;

/**
 * `text` with ordinary email addresses replaced; a package version such as `name@1.2.3` is left
 * alone. Each name is read back from its `@`, so long text without one costs a single pass.
 */
export function withoutEmails(text: string): string {
  let result = '';
  let done = 0;
  for (const { 0: host, index } of text.matchAll(EMAIL_HOST)) {
    const before = host.startsWith('@') ? BEFORE_NAME : BEFORE_ENCODED_NAME;
    let start = index;
    while (start > done && !before.test(text[start - 1])) start -= 1;
    if (start === index) continue;
    result += `${text.slice(done, start)}[email]`;
    done = index + host.length;
  }
  return result + text.slice(done);
}

export const townExternalUrlSchema = z.url({ protocol: /^https$/ }).max(4096);

const envelope = { town: z.literal(1) };

/** What the page may say. Unknown kinds fail the parse and are ignored. */
export const townFrameMessageSchema = z.discriminatedUnion('kind', [
  z.object({ ...envelope, kind: z.literal('ready') }),
  z.object({
    ...envelope,
    kind: z.literal('request'),
    id: z.string().min(1).max(128),
    method: z.string(),
    path: z.string(),
    body: z.unknown().optional(),
  }),
  z.object({ ...envelope, kind: z.literal('open-session'), sessionId: z.string().min(1).max(256) }),
  z.object({ ...envelope, kind: z.literal('open-artifact'), artifactId: z.string().min(1).max(256) }),
  z.object({ ...envelope, kind: z.literal('open-connectors') }),
  z.object({ ...envelope, kind: z.literal('portrait'), id: z.string().min(1).max(128), login: z.string().max(256) }),
  z.object({ ...envelope, kind: z.literal('focused'), id: z.string().min(1).max(128), found: z.boolean() }),
  z.object({ ...envelope, kind: z.literal('open-external'), url: z.string().min(1).max(4096) }),
]);

/** One of this app's own coding sessions, as the page draws it. */
export interface TownSession {
  id: string;
  title: string;
  /** The project's folder name, never its path. */
  project: string;
  state: AgentState;
}

/** One of this app's own chats. */
export interface TownChat {
  id: string;
  title: string;
}

/** One of the account's artifacts, whichever client made it. */
export interface TownArtifact {
  id: string;
  title: string;
  /** The server's artifact type: 'html', 'react', 'svg', ... New ones may appear. */
  type: string;
  /** The conversation it was made in, or null when that is not one of this app's. */
  sessionId: string | null;
}

export interface TownUser {
  id: string;
  name: string;
  isAdmin: boolean;
}

/** What the page can be asked to show: a coding session, a chat or an artifact from the lists it was sent. */
export interface TownTarget {
  type: 'session' | 'chat' | 'artifact';
  id: string;
}

export type TownHostMessage =
  | { kind: 'init'; user: TownUser; theme: 'dark' | 'light'; reducedMotion: boolean; visible: boolean }
  | ({ kind: 'response'; id: string } & TownResponse)
  | { kind: 'ws'; action: string; message: unknown }
  | { kind: 'ws-state'; connected: boolean }
  | { kind: 'sessions'; sessions: TownSession[] }
  | { kind: 'chats'; chats: TownChat[] }
  | { kind: 'artifacts'; artifacts: TownArtifact[] }
  /** Without `dataUrl` there is no picture for that login. */
  | { kind: 'portrait'; id: string; dataUrl?: string }
  /** Go to where the target stands, changing nothing. The page answers `focused` under the same id. */
  | { kind: 'focus'; id: string; target: TownTarget }
  | { kind: 'visible'; visible: boolean };

export type TownAvailability = 'available' | 'unavailable' | 'unreachable' | 'signed-out';

export type TownPage = {
  /** Stable for this account and server so its browser storage stays in its own origin. */
  origin: string;
  /** The renderer's reference to this page's current sign-in. Never sent into the frame. */
  viewId: string;
};

/** A page the server publishes that is not on this computer, and is downloaded only once the user agrees. */
export type TownOffer = {
  /** Hash of the manifest the user is asked about. Agreeing covers this exact page and no other. */
  id: string;
  /** The server's host. */
  server: string;
  /** Total size of the files still missing. */
  bytes: number;
};

export type TownPrepared =
  /** `update` is a different page the server publishes now; the one already on disk opens meanwhile. */
  | { ok: true; page: TownPage; update?: TownOffer }
  | { ok: false; kind: 'ask'; offer: TownOffer }
  | { ok: false; kind: 'signed-out' | 'needs-update' | 'failed'; error: string };

/** Pushed on `town:live` while the place is on screen. */
export type TownLiveEvent = Extract<TownHostMessage, { kind: 'ws' | 'ws-state' }>;

/** A place or sidebar chord pressed while the frame has the keyboard; see main/town/townKeys.ts. */
export interface TownChord {
  code: string;
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
}

export interface TownApi {
  /** Successful availability is cached for the current sign-in. */
  availability(): Promise<TownAvailability>;
  /** Verify the files on disk and return the page to frame, or what to ask first. Downloads no file of the page. */
  prepare(): Promise<TownPrepared>;
  /**
   * The user agreed to the offer with this id: download it and return the page. Main refuses any id
   * but the last one it offered, and asks again when the server has since published another page.
   */
  download(offerId: string): Promise<TownPrepared>;
  /** Main checks all of it: the method, the path against its allowlist, the body's size. */
  request(viewId: string, request: { method: string; path: string; body?: unknown }): Promise<TownResponse>;
  /** The picture of a GitHub account as a data URL, or null when there is none to show. */
  portrait(viewId: string, login: string): Promise<string | null>;
  /** Https only; main validates. */
  openExternal(viewId: string, url: string): Promise<void>;
  /** Whether the place is on screen; realtime frames are pushed only while it is. */
  setVisible(viewId: string, visible: boolean): Promise<void>;
  onLive(listener: (viewId: string, event: TownLiveEvent) => void): () => void;
  onChord(listener: (chord: TownChord) => void): () => void;
}
