import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { NO_SKILLS, type SkillsScope, type SkillsState } from '@shared/skills';
import { hostChat } from '../host/hostChat';
import type { SessionCapabilities } from '../host/sessionCapabilities';

export interface SkillsController extends SkillsState {
  /** Re-read from disk. The picker calls this when it opens, so a skill written a minute ago shows. */
  refresh: () => Promise<void>;
  /** Let this conversation's project contribute its skills, and remember the answer for that path. */
  trustProject: () => Promise<void>;
  /** The session's host cannot list skills (it predates `skills/list`), so the picker says so. */
  unavailable: boolean;
}

/**
 * Where a conversation's skills are read from: this machine over IPC, the remote host the session
 * lives on, or nowhere, for a remote host that does not serve the skills list.
 */
export type SkillsSource = { kind: 'local' } | { kind: 'host'; hostId: string } | { kind: 'unavailable' };

export const LOCAL_SKILLS: SkillsSource = { kind: 'local' };
const UNAVAILABLE_SKILLS: SkillsSource = { kind: 'unavailable' };

/**
 * The source for a session on `hostId`, given what that session can do (sessionCapabilities). A
 * host that is not connected advertises nothing, so only a connected one is judged too old; an
 * offline one is asked anyway and lists nothing until it is back (the picker re-reads on open).
 */
export function skillsSourceFor(
  hostId: string,
  capabilities: Pick<SessionCapabilities, 'desktopChat' | 'skills'>,
  hostConnected: boolean
): SkillsSource {
  if (capabilities.desktopChat) return LOCAL_SKILLS;
  return capabilities.skills || !hostConnected ? { kind: 'host', hostId } : UNAVAILABLE_SKILLS;
}

type SkillsReader = {
  list: (scope: SkillsScope) => Promise<SkillsState>;
  setProjectTrusted: (scope: SkillsScope, expectedProjectDirectory: string) => Promise<SkillsState>;
};

function readerFor(hostId: string | null): SkillsReader {
  if (hostId === null) {
    return {
      list: scope => window.b4m.chat.listSkills(scope),
      setProjectTrusted: (scope, expected) => window.b4m.chat.setProjectSkillsTrusted(scope, true, expected),
    };
  }
  return {
    list: scope => hostChat.listSkills(hostId, scope),
    setProjectTrusted: (scope, expected) => hostChat.setProjectSkillsTrusted(hostId, scope, true, expected),
  };
}

/**
 * The skills the open conversation - saved, or a draft not yet sent - can run, from the machine
 * that runs its turns (see SkillsSource).
 *
 * Read on demand rather than pushed, unlike the MCP servers: nothing changes a skill set except
 * the user editing a markdown file or trusting a project, so there is no transition worth
 * subscribing to - and the picker asks for a fresh read every time it opens, which covers the
 * file they just wrote.
 */
export function useSkills(scope: SkillsScope | null, source: SkillsSource = LOCAL_SKILLS): SkillsController {
  const [result, setResult] = useState<{ scope: SkillsScope | null; state: SkillsState } | null>(null);
  const unavailable = source.kind === 'unavailable';
  const hostId = source.kind === 'host' ? source.hostId : null;
  const sessionId = !unavailable && scope && 'sessionId' in scope ? scope.sessionId : null;
  const isDraft = !unavailable && !!scope && 'draftDirectory' in scope;
  const draftDirectory = scope && 'draftDirectory' in scope ? scope.draftDirectory : null;
  // hostId is a dependency so a new host gives a new scope object, which drops the old host's list.
  const stable = useMemo<SkillsScope | null>(
    () => (sessionId ? { sessionId } : isDraft ? { draftDirectory } : null),
    [sessionId, isDraft, draftDirectory, hostId]
  );
  const reader = useMemo(() => readerFor(hostId), [hostId]);
  // A draft's folder can change while a read is in flight; only the latest read may land.
  const latest = useRef(0);
  const currentScope = useRef(stable);
  useLayoutEffect(() => {
    currentScope.current = stable;
    return () => {
      currentScope.current = null;
      latest.current++;
    };
  }, [stable]);

  // A failed read lists nothing; a failed trust leaves the list (and its Trust button) as it was.
  const load = useCallback(
    async (read: (scope: SkillsScope) => Promise<SkillsState>, onFailure: 'empty' | 'keep' = 'empty') => {
      if (currentScope.current !== stable) return;
      const request = ++latest.current;
      const next = stable ? await readOrNull(read, stable) : NO_SKILLS;
      if (next === null && onFailure === 'keep') return;
      if (request === latest.current && currentScope.current === stable) {
        setResult({ scope: stable, state: next ?? NO_SKILLS });
      }
    },
    [stable]
  );

  const refresh = useCallback(() => load(reader.list), [load, reader]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const trustProject = useCallback(async () => {
    const displayedProject = result?.scope === stable ? result.state.untrustedProject : null;
    if (!stable || currentScope.current !== stable || !displayedProject) return;
    await load(target => reader.setProjectTrusted(target, displayedProject), 'keep');
  }, [stable, result, load, reader]);

  // Mask during render: an effect-only reset leaves the previous project's Trust button clickable.
  const state = result?.scope === stable ? result.state : NO_SKILLS;
  return { ...state, refresh, trustProject, unavailable };
}

/** Null when the read failed (a host that dropped mid-read, say), rather than a rejected promise. */
async function readOrNull(
  read: (scope: SkillsScope) => Promise<SkillsState>,
  scope: SkillsScope
): Promise<SkillsState | null> {
  try {
    return await read(scope);
  } catch (error) {
    console.warn('Could not read the skills list', error);
    return null;
  }
}
