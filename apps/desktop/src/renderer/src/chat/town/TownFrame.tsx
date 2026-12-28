import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import Box from '@mui/joy/Box';
import { useTheme } from '@mui/joy/styles';
import {
  townFrameMessageSchema,
  type TownApi,
  type TownArtifact,
  type TownChat,
  type TownHostMessage,
  type TownPage,
  type TownSession,
  type TownTarget,
  type TownUser,
} from '@shared/town';
import { isEditable } from '../orchestrator/ambient';

/** At most one snapshot of a kind this often (ms); a busy turn moves the status feed far faster. */
export const SNAPSHOT_INTERVAL_MS = 500;

/** How long the page has to say whether it found what it was asked to show (ms). */
export const FOCUS_TIMEOUT_MS = 10_000;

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
const userIsActing = () => navigator.userActivation?.isActive === true;

/**
 * False while a dialog is open, once the user has moved on from `from` (what had focus when the
 * Town came on screen), or in a text field or an open menu that is still on screen. A `from` that
 * is gone, as a menu item is once picked, says nothing about where the user went.
 */
function focusIsFree(from: Element | null): boolean {
  if (document.querySelector('[aria-modal="true"]')) return false;
  const active = document.activeElement;
  // A field in the place just left can still have focus for a moment after it is hidden.
  if (!active || active === document.body || active.checkVisibility?.() === false) return true;
  if (from?.isConnected && active !== from) return false;
  return !isEditable(active) && !active.closest('[role="dialog"], [role="menu"], [role="listbox"]');
}

/** The ids in the lists last sent to the page now in the frame. */
type Shown = Readonly<Record<TownTarget['type'], readonly string[]>>;
const NOTHING_SHOWN: Shown = { session: [], chat: [], artifact: [] };

type Post = (message: TownHostMessage) => void;

/**
 * Sends a list whole, each time the page says it is ready and whenever what is in it changes.
 * Returns the ids in the list the page holds.
 */
function useSnapshot<T extends { id: string }>(
  ready: number,
  post: Post,
  shown: RefObject<Shown>,
  type: TownTarget['type'],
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
        const ids = sending.map(row => row.id);
        shown.current = { ...shown.current, [type]: ids };
        post(message.current(sending));
        setHeld({ ready, ids });
      },
      Math.max(0, wait)
    );
    return () => clearTimeout(timer);
  }, [ready, post, shown, type, snapshot]);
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
  page: TownPage;
  user: TownUser;
  sessions: TownSession[];
  chats: TownChat[];
  artifacts: TownArtifact[];
  /** The Town is the place on screen. */
  active: boolean;
  /** What had focus when the Town last came on screen. */
  cameFrom: RefObject<Element | null>;
  /** `active`, and the window itself can be seen. */
  visible: boolean;
  focus: TownFocus | null;
  onReady(): void;
  onOpenSession(sessionId: string): void;
  onOpenArtifact(artifactId: string): void;
  onOpenConnectors(): void;
  /** `found` is false too when the page did not answer in time. */
  onFocused(found: boolean): void;
}

/** The framed page and the messages to and from it. Main decides what a request may do; this checks who asks. */
export function TownFrame(props: TownFrameProps) {
  const {
    api,
    page: { origin, viewId },
    sessions,
    chats,
    artifacts,
    active,
    cameFrom,
    visible,
    focus,
  } = props;
  const { id, name, isAdmin } = props.user;
  const theme = useTheme().palette.mode === 'dark' ? 'dark' : 'light';
  const reducedMotion = useReducedMotion();
  const frame = useRef<HTMLIFrameElement | null>(null);
  /** Counts the page's `ready` messages: it says so again after reloading itself. */
  const [ready, setReady] = useState(0);
  const latest = useRef(props);
  latest.current = props;
  const post = useCallback<Post>(
    message => frame.current?.contentWindow?.postMessage({ town: 1, ...message }, origin),
    [origin]
  );
  const shown = useRef<Shown>(NOTHING_SHOWN);

  useEffect(() => {
    let live = true;
    let documentVersion = 0;
    const relay = async (requestId: string, request: { method: string; path: string; body?: unknown }) => {
      const version = documentVersion;
      const response = await api
        .request(viewId, request)
        .catch(() => ({ ok: false, status: 0, error: 'The request could not be sent.' }));
      if (live && version === documentVersion) post({ kind: 'response', id: requestId, ...response });
    };
    const portrait = async (requestId: string, login: string) => {
      const version = documentVersion;
      const dataUrl = await api.portrait(viewId, login).catch(() => null);
      if (live && version === documentVersion)
        post({ kind: 'portrait', id: requestId, ...(dataUrl ? { dataUrl } : {}) });
    };
    /** Only something the page was shown and that is still there, and only for a user acting on it. */
    const mayOpen = (id: string, type: TownTarget['type'], rows: readonly { id: string }[]) =>
      latest.current.visible && userIsActing() && shown.current[type].includes(id) && rows.some(row => row.id === id);
    const onMessage = (event: MessageEvent<unknown>) => {
      if (!frame.current || event.source !== frame.current.contentWindow || event.origin !== origin) return;
      const parsed = townFrameMessageSchema.safeParse(event.data);
      if (!parsed.success) return;
      const message = parsed.data;
      switch (message.kind) {
        case 'ready':
          documentVersion += 1;
          shown.current = NOTHING_SHOWN;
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
          if (
            mayOpen(message.sessionId, 'session', latest.current.sessions) ||
            mayOpen(message.sessionId, 'chat', latest.current.chats)
          ) {
            latest.current.onOpenSession(message.sessionId);
          }
          return;
        case 'open-artifact':
          if (mayOpen(message.artifactId, 'artifact', latest.current.artifacts)) {
            latest.current.onOpenArtifact(message.artifactId);
          }
          return;
        case 'open-connectors':
          if (latest.current.visible && userIsActing()) latest.current.onOpenConnectors();
          return;
        case 'portrait':
          void portrait(message.id, message.login);
          return;
        case 'focused':
          if (latest.current.focus?.id === message.id) latest.current.onFocused(message.found);
          return;
        case 'open-external':
          if (latest.current.visible && userIsActing()) {
            void api.openExternal(viewId, message.url).catch(() => console.warn('Town: could not open the link.'));
          }
          return;
      }
    };
    window.addEventListener('message', onMessage);
    return () => {
      live = false;
      window.removeEventListener('message', onMessage);
    };
  }, [api, origin, post, viewId]);

  useEffect(
    () =>
      api.onLive((id, event) => {
        if (id === viewId && latest.current.visible) post(event);
      }),
    [api, post, viewId]
  );

  // Once each time the user comes here, so keys work in the page without a click first.
  const opened = active && ready > 0;
  useEffect(() => {
    if (opened && focusIsFree(cameFrom.current)) frame.current?.focus({ preventScroll: true });
  }, [opened, cameFrom]);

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
    void api.setVisible(viewId, true).catch(() => console.warn('Town: could not start live updates.'));
    return () => {
      void api.setVisible(viewId, false).catch(() => console.warn('Town: could not pause live updates.'));
    };
  }, [api, ready, viewId, visible]);

  const held = {
    session: useSnapshot(ready, post, shown, 'session', sessions, rows => ({ kind: 'sessions', sessions: rows })),
    chat: useSnapshot(ready, post, shown, 'chat', chats, rows => ({ kind: 'chats', chats: rows })),
    artifact: useSnapshot(ready, post, shown, 'artifact', artifacts, rows => ({ kind: 'artifacts', artifacts: rows })),
  };
  const holds = focus !== null && held[focus.target.type].includes(focus.target.id);
  useFocus(ready, post, focus, holds, props.onFocused);

  return (
    <Box
      component="iframe"
      ref={frame}
      src={`${origin}/`}
      title="Town"
      sandbox={FRAME_SANDBOX}
      allow="clipboard-write; autoplay"
      sx={{ flex: 1, width: '100%', minHeight: 0, border: 0, display: 'block' }}
      data-testid="town-frame"
    />
  );
}
