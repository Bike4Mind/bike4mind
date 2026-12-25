import { useEffect, useRef, useState } from 'react';
import Box from '@mui/joy/Box';
import { useTheme } from '@mui/joy/styles';
import {
  TOWN_ORIGIN,
  TOWN_URL,
  townFrameMessageSchema,
  type TownApi,
  type TownArtifact,
  type TownChat,
  type TownHostMessage,
  type TownSession,
  type TownTarget,
  type TownUser,
} from '@shared/town';
import { isEditable } from '../orchestrator/ambient';

/** At most one snapshot of a kind this often (ms); a busy turn moves the status feed far faster. */
export const SNAPSHOT_INTERVAL_MS = 500;

/** How long the page has to say whether it found what it was asked to show (ms). */
export const FOCUS_TIMEOUT_MS = 5_000;

/** Something to show the page, once per `id`. */
export interface TownFocus {
  id: string;
  target: TownTarget;
}

/**
 * The page needs its own origin for storage and for the scripts its CSP names as `'self'`.
 * `allow-scripts` with `allow-same-origin` only undoes a sandbox when the frame shares its
 * parent's origin, and this one never does: its scheme serves nothing but the town's files, so the
 * parent's window, storage and `window.b4m` stay out of its reach. `allow-forms` lets a submit
 * event fire; the CSP's `form-action 'none'` stops every form from posting. No popups, no
 * downloads, no dialogs, and no navigating the window.
 */
const FRAME_SANDBOX = 'allow-scripts allow-same-origin allow-forms';

const REDUCED_MOTION = '(prefers-reduced-motion: reduce)';

function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(() => window.matchMedia(REDUCED_MOTION).matches);
  useEffect(() => {
    const query = window.matchMedia(REDUCED_MOTION);
    const onChange = () => setReduced(query.matches);
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, []);
  return reduced;
}

/** A click or key press just now, in this window or the frame inside it. */
const userIsActing = () => navigator.userActivation?.isActive ?? true;

/** False while a dialog is open, or the user is in a text field or an open menu that is still on screen. */
function focusIsFree(): boolean {
  if (document.querySelector('[aria-modal="true"]')) return false;
  const active = document.activeElement;
  // A field in the place just left can still have focus for a moment after it is hidden.
  if (!active || active.checkVisibility?.() === false) return true;
  return !isEditable(active) && !active.closest('[role="dialog"], [role="menu"], [role="listbox"]');
}

const lists = (id: string, ...rows: { id: string }[][]) => rows.some(list => list.some(row => row.id === id));

type Post = (message: TownHostMessage) => void;

/**
 * Sends a list whole, each time the page says it is ready and whenever what is in it changes.
 * Returns the ids in the list the page holds.
 */
function useSnapshot<T extends { id: string }>(
  ready: number,
  post: Post,
  rows: T[],
  toMessage: (rows: T[]) => TownHostMessage
): readonly string[] {
  const snapshot = JSON.stringify(rows);
  const message = useRef(toMessage);
  message.current = toMessage;
  const [held, setHeld] = useState<{ ready: number; ids: readonly string[] }>({ ready: 0, ids: [] });
  const sent = useRef({ ready: 0, snapshot: '', at: 0 });
  useEffect(() => {
    if (!ready || (sent.current.ready === ready && sent.current.snapshot === snapshot)) return;
    const wait = sent.current.ready === ready ? sent.current.at + SNAPSHOT_INTERVAL_MS - Date.now() : 0;
    const timer = setTimeout(
      () => {
        sent.current = { ready, snapshot, at: Date.now() };
        const sending = JSON.parse(snapshot) as T[];
        post(message.current(sending));
        setHeld({ ready, ids: sending.map(row => row.id) });
      },
      Math.max(0, wait)
    );
    return () => clearTimeout(timer);
  }, [ready, post, snapshot]);
  return held.ready === ready ? held.ids : [];
}

/** Asks the page to show `focus` once it holds the target, and reports whether it did. */
function useFocus(
  ready: number,
  post: Post,
  focus: TownFocus | null,
  holds: boolean,
  onFocused: (found: boolean) => void
) {
  const latest = useRef(onFocused);
  latest.current = onFocused;
  const sent = useRef('');
  const id = focus?.id;
  const type = focus?.target.type;
  const targetId = focus?.target.id;
  useEffect(() => {
    if (!ready || id === undefined || type === undefined || targetId === undefined) return;
    const key = `${ready}:${id}`;
    if (holds && sent.current !== key) {
      sent.current = key;
      post({ kind: 'focus', id, target: { type, id: targetId } });
    }
    const timer = setTimeout(() => latest.current(false), FOCUS_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [ready, post, id, type, targetId, holds]);
}

interface TownFrameProps {
  api: TownApi;
  user: TownUser;
  sessions: TownSession[];
  chats: TownChat[];
  artifacts: TownArtifact[];
  /** The Town is the place on screen. */
  active: boolean;
  /** `active`, and the window itself can be seen. */
  visible: boolean;
  focus: TownFocus | null;
  onReady(): void;
  onOpenSession(sessionId: string): void;
  onOpenArtifact(artifactId: string): void;
  /** `found` is false too when the page did not answer in time. */
  onFocused(found: boolean): void;
}

/** The framed page and the messages to and from it. Main decides what a request may do; this checks who asks. */
export function TownFrame(props: TownFrameProps) {
  const { api, sessions, chats, artifacts, active, visible, focus } = props;
  const { id, name, isAdmin } = props.user;
  const theme = useTheme().palette.mode === 'dark' ? 'dark' : 'light';
  const reducedMotion = useReducedMotion();
  const frame = useRef<HTMLIFrameElement | null>(null);
  /** Counts the page's `ready` messages: it says so again after reloading itself. */
  const [ready, setReady] = useState(0);
  const latest = useRef(props);
  latest.current = props;
  const post = useRef<Post>(message => {
    frame.current?.contentWindow?.postMessage({ town: 1, ...message }, TOWN_ORIGIN);
  }).current;

  useEffect(() => {
    let live = true;
    const relay = async (requestId: string, request: { method: string; path: string; body?: unknown }) => {
      const response = await latest.current.api
        .request(request)
        .catch(() => ({ ok: false, status: 0, error: 'The request could not be sent.' }));
      if (live) post({ kind: 'response', id: requestId, ...response });
    };
    const portrait = async (requestId: string, login: string) => {
      const dataUrl = await latest.current.api.portrait(login).catch(() => null);
      if (live) post({ kind: 'portrait', id: requestId, ...(dataUrl ? { dataUrl } : {}) });
    };
    const onMessage = (event: MessageEvent<unknown>) => {
      if (!frame.current || event.source !== frame.current.contentWindow || event.origin !== TOWN_ORIGIN) return;
      const parsed = townFrameMessageSchema.safeParse(event.data);
      if (!parsed.success) return;
      const message = parsed.data;
      switch (message.kind) {
        case 'ready':
          setReady(count => count + 1);
          latest.current.onReady();
          return;
        case 'request':
          void relay(message.id, {
            method: message.method,
            path: message.path,
            ...(message.body === undefined ? {} : { body: message.body }),
          });
          return;
        case 'open-session':
          if (userIsActing() && lists(message.sessionId, latest.current.sessions, latest.current.chats))
            latest.current.onOpenSession(message.sessionId);
          return;
        case 'open-artifact':
          if (userIsActing() && lists(message.artifactId, latest.current.artifacts))
            latest.current.onOpenArtifact(message.artifactId);
          return;
        case 'portrait':
          void portrait(message.id, message.login);
          return;
        case 'focused':
          if (latest.current.focus?.id === message.id) latest.current.onFocused(message.found);
          return;
        case 'open-external':
          if (userIsActing()) void latest.current.api.openExternal(message.url);
          return;
      }
    };
    window.addEventListener('message', onMessage);
    return () => {
      live = false;
      window.removeEventListener('message', onMessage);
    };
  }, [post]);

  useEffect(() => api.onLive(post), [api, post]);

  // Once each time the user comes here, so keys work in the page without a click first.
  const opened = active && ready > 0;
  useEffect(() => {
    if (opened && focusIsFree()) frame.current?.focus({ preventScroll: true });
  }, [opened]);

  // The shell's chords are bound on this window, which hears no keys while the frame has them.
  useEffect(
    () => api.onChord(chord => window.dispatchEvent(new KeyboardEvent('keydown', { ...chord, cancelable: true }))),
    [api]
  );

  const visibleNow = useRef(visible);
  visibleNow.current = visible;
  useEffect(() => {
    if (!ready) return;
    post({
      kind: 'init',
      user: { id, name, isAdmin },
      theme,
      reducedMotion,
      visible: visibleNow.current,
    });
  }, [ready, post, id, name, isAdmin, theme, reducedMotion]);

  useEffect(() => {
    if (!ready) return;
    post({ kind: 'visible', visible });
  }, [ready, post, visible]);

  useEffect(() => {
    if (!ready || !visible) return;
    void api.setVisible(true);
    return () => {
      void api.setVisible(false);
    };
  }, [api, ready, visible]);

  const held = {
    session: useSnapshot(ready, post, sessions, rows => ({ kind: 'sessions', sessions: rows })),
    chat: useSnapshot(ready, post, chats, rows => ({ kind: 'chats', chats: rows })),
    artifact: useSnapshot(ready, post, artifacts, rows => ({ kind: 'artifacts', artifacts: rows })),
  };
  const holds = focus !== null && held[focus.target.type].includes(focus.target.id);
  useFocus(ready, post, focus, holds, props.onFocused);

  return (
    <Box
      component="iframe"
      ref={frame}
      src={TOWN_URL}
      title="Town"
      sandbox={FRAME_SANDBOX}
      allow="clipboard-write; autoplay"
      sx={{ flex: 1, width: '100%', minHeight: 0, border: 0, display: 'block' }}
      data-testid="town-frame"
    />
  );
}
