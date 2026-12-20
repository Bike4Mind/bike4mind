import { useCallback, useEffect, useMemo, useState } from 'react';
import { EMPTY_SIDEBAR_SECTIONS, sectionOf, type SidebarSectionsState } from '@shared/sidebarSections';

export interface SidebarSectionActions {
  /** Makes a section and, when given a session, moves it in. */
  create: (name: string, sessionId?: string) => void;
  rename: (sectionId: string, name: string) => void;
  remove: (sectionId: string) => void;
  /** Null takes the session out of its section. */
  move: (sessionId: string, sectionId: string | null) => void;
  /** Moves each session in turn; resolves to the ids that did not move. */
  moveMany: (sessionIds: readonly string[], sectionId: string | null) => Promise<string[]>;
  /** Makes a section holding the first session, then moves the rest in; resolves to the ids left out. */
  createWith: (name: string, sessionIds: readonly string[]) => Promise<string[]>;
}

/**
 * The user's sidebar sections, as main last reported them. Every change answers with the whole
 * state, so there is no optimistic copy here to drift from the file.
 */
export function useSidebarSections(): {
  sections: SidebarSectionsState;
  actions: SidebarSectionActions;
  /**
   * Takes a state main handed back from another call - creating a session in a section. The
   * write already succeeded, so it clears a previous failure like any other change that lands.
   */
  adopt: (state: SidebarSectionsState) => void;
  /** Reports that main could not file a new session in the section the user asked for. */
  placementFailed: () => void;
  /** Set when the last change failed to save; cleared by the next one that succeeds. */
  error: string | null;
  dismissError: () => void;
} {
  const [sections, setSections] = useState<SidebarSectionsState>(EMPTY_SIDEBAR_SECTIONS);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    window.b4m.sidebar
      .getSections()
      .then(state => {
        if (live) setSections(state);
      })
      .catch((error: unknown) => console.error('Could not load sidebar sections', error));
    return () => {
      live = false;
    };
  }, []);

  // The sidebar stays usable on a failed write - it just keeps the state it had - so the failure
  // is logged and surfaced as a dismissible message rather than raised into a render.
  const apply = useCallback((change: Promise<SidebarSectionsState>) => {
    change
      .then(state => {
        setSections(state);
        setError(null);
      })
      .catch((cause: unknown) => {
        console.error('Could not update sidebar sections', cause);
        setError('Could not save that section change.');
      });
  }, []);
  // One write at a time: every write answers with the whole file, so parallel ones would race
  // and the last answer to arrive could drop an earlier move.
  const moveInTurn = useCallback(async (sessionIds: readonly string[], sectionId: string | null) => {
    const failed: string[] = [];
    let last: SidebarSectionsState | null = null;
    for (const id of sessionIds) {
      try {
        last = await window.b4m.sidebar.moveSession(id, sectionId);
      } catch (cause: unknown) {
        console.error('Could not move a session into its section', cause);
        failed.push(id);
      }
    }
    if (last) setSections(last);
    return failed;
  }, []);
  const dismissError = useCallback(() => setError(null), []);
  const adopt = useCallback((state: SidebarSectionsState) => {
    setSections(state);
    setError(null);
  }, []);
  const placementFailed = useCallback(() => setError('Could not put the new session in its section.'), []);

  const actions = useMemo<SidebarSectionActions>(
    () => ({
      create: (name, sessionId) => apply(window.b4m.sidebar.createSection(name, sessionId)),
      rename: (sectionId, name) => apply(window.b4m.sidebar.renameSection(sectionId, name)),
      remove: sectionId => apply(window.b4m.sidebar.deleteSection(sectionId)),
      move: (sessionId, sectionId) => apply(window.b4m.sidebar.moveSession(sessionId, sectionId)),
      moveMany: moveInTurn,
      createWith: async (name, sessionIds) => {
        const [first, ...rest] = sessionIds;
        if (first === undefined) return [];
        let created: SidebarSectionsState;
        try {
          created = await window.b4m.sidebar.createSection(name, first);
        } catch (cause: unknown) {
          console.error('Could not create the section', cause);
          return [...sessionIds];
        }
        setSections(created);
        const sectionId = sectionOf(created, first);
        if (!sectionId) return [...rest];
        return moveInTurn(rest, sectionId);
      },
    }),
    [apply, moveInTurn]
  );

  return { sections, actions, adopt, placementFailed, error, dismissError };
}
