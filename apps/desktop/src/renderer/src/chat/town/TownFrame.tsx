import { useEffect, useMemo, useRef, useState } from 'react';
import Box from '@mui/joy/Box';
import { useTheme } from '@mui/joy/styles';
import {
  TOWN_ORIGIN,
  TOWN_URL,
  townFrameMessageSchema,
  type TownApi,
  type TownHostMessage,
  type TownSession,
  type TownUser,
} from '@shared/town';

/** At most one session snapshot this often (ms); a busy turn moves the status feed far faster. */
export const SESSIONS_INTERVAL_MS = 500;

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

interface TownFrameProps {
  api: TownApi;
  user: TownUser;
  sessions: readonly TownSession[];
  visible: boolean;
  onReady(): void;
  onOpenSession(sessionId: string): void;
}

/** The framed page and the messages to and from it. Main decides what a request may do; this checks who asks. */
export function TownFrame(props: TownFrameProps) {
  const { api, sessions, visible } = props;
  const { id, name, isAdmin } = props.user;
  const theme = useTheme().palette.mode === 'dark' ? 'dark' : 'light';
  const reducedMotion = useReducedMotion();
  const frame = useRef<HTMLIFrameElement | null>(null);
  /** Counts the page's `ready` messages: it says so again after reloading itself. */
  const [ready, setReady] = useState(0);
  const latest = useRef(props);
  latest.current = props;
  const post = useRef((message: TownHostMessage) => {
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
          if (userIsActing() && latest.current.sessions.some(session => session.id === message.sessionId))
            latest.current.onOpenSession(message.sessionId);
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

  const snapshot = useMemo(() => JSON.stringify(sessions), [sessions]);
  const sent = useRef<{ ready: number; snapshot: string; at: number }>({ ready: 0, snapshot: '', at: 0 });
  useEffect(() => {
    if (!ready || (sent.current.ready === ready && sent.current.snapshot === snapshot)) return;
    const wait = sent.current.ready === ready ? sent.current.at + SESSIONS_INTERVAL_MS - Date.now() : 0;
    const timer = setTimeout(
      () => {
        sent.current = { ready, snapshot, at: Date.now() };
        post({ kind: 'sessions', sessions: JSON.parse(snapshot) as TownSession[] });
      },
      Math.max(0, wait)
    );
    return () => clearTimeout(timer);
  }, [ready, post, snapshot]);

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
