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

export interface TownUser {
  id: string;
  name: string;
  isAdmin: boolean;
}

export type TownHostMessage =
  | { kind: 'init'; user: TownUser; theme: 'dark' | 'light'; reducedMotion: boolean; visible: boolean }
  | ({ kind: 'response'; id: string } & TownResponse)
  | { kind: 'ws'; action: string; message: unknown }
  | { kind: 'ws-state'; connected: boolean }
  | { kind: 'sessions'; sessions: TownSession[] }
  | { kind: 'visible'; visible: boolean };

export type TownAvailability = 'available' | 'unavailable' | 'unreachable' | 'signed-out';

export type TownPage = {
  /** Stable for this account and server so its browser storage stays in its own origin. */
  origin: string;
  /** The renderer's reference to this page's current sign-in. Never sent into the frame. */
  viewId: string;
};

export type TownPrepared =
  { ok: true; page: TownPage } | { ok: false; kind: 'signed-out' | 'needs-update' | 'failed'; error: string };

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
  /** Fetch and verify the files and return the page to frame. */
  prepare(): Promise<TownPrepared>;
  /** Main checks all of it: the method, the path against its allowlist, the body's size. */
  request(viewId: string, request: { method: string; path: string; body?: unknown }): Promise<TownResponse>;
  /** Https only; main validates. */
  openExternal(viewId: string, url: string): Promise<void>;
  /** Whether the place is on screen; realtime frames are pushed only while it is. */
  setVisible(viewId: string, visible: boolean): Promise<void>;
  onLive(listener: (viewId: string, event: TownLiveEvent) => void): () => void;
  onChord(listener: (chord: TownChord) => void): () => void;
}
