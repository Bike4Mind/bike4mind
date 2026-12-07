import { useCallback, useEffect, useRef, useState } from 'react';
import type { BackgroundProcessInfo, ChatMoveToBackgroundResult } from '@shared/chat';
import { hostChat } from '../host/hostChat';
import { useSessionEvents } from '../host/useSessionEvents';

/** Per process, in the panel. Live output is a view, not a record - main holds the real buffer. */
const MAX_PANEL_CHARS = 20_000;

export interface BackgroundProcessView extends BackgroundProcessInfo {
  /** The tail of what it has printed, as the panel shows it. */
  output: string;
}

export interface BackgroundProcessesController {
  processes: BackgroundProcessView[];
  running: number;
  stop: (processId: string) => void;
  /**
   * Move a command still running in the foreground here, by the tool call waiting on it. The
   * process it becomes arrives on the usual status push, so nothing is inserted locally.
   */
  moveToBackground: (callId: string) => Promise<ChatMoveToBackgroundResult>;
  /** Drop the ended ones from this window's list. Kills nothing; see `clearFinished` below. */
  clearFinished: () => void;
}

/**
 * The conversation's background processes, kept in step with main.
 *
 * Main owns them outright, so this holds nothing it cannot rebuild: on mount - including after
 * a window reload, which kills the renderer and nothing else - it asks for the current list and
 * each process's buffered tail, then follows the live stream from there.
 */
export function useBackgroundProcesses(sessionId: string | null): BackgroundProcessesController {
  const [processes, setProcesses] = useState<BackgroundProcessView[]>([]);
  // Bumped by a resync, which may have skipped output: the list and its tails are read again.
  const [reads, setReads] = useState(0);
  const addedDuringLoad = useRef(new Set<string>());

  // Another conversation's rows must never show under this one's id, whether or not its load succeeds.
  useEffect(() => {
    setProcesses([]);
  }, [sessionId]);

  useEffect(() => {
    if (!sessionId) return;

    let current = true;
    addedDuringLoad.current.clear();
    const load = async () => {
      const list = await hostChat.listBackgroundProcesses(sessionId);
      const withOutput = await Promise.all(
        list.map(async info => ({
          ...info,
          // A process pruned between the list and its read keeps its row, with no output.
          output: await hostChat.readBackgroundOutput(sessionId, info.id).catch(() => ''),
        }))
      );
      if (!current) return;
      // Rows a status event added mid-load are newer than the list; anything else absent from it is gone.
      setProcesses(live => {
        const loaded = new Set(withOutput.map(entry => entry.id));
        const added = live.filter(entry => addedDuringLoad.current.has(entry.id) && !loaded.has(entry.id));
        return [...withOutput, ...added];
      });
    };
    // The host may be unreachable, or too old to list; show nothing rather than a stale list.
    load().catch(error => {
      console.warn('Could not read the background processes', error);
      if (current) setProcesses([]);
    });

    return () => {
      current = false;
    };
  }, [sessionId, reads]);

  useSessionEvents(sessionId, {
    resync: () => setReads(count => count + 1),
    event: event => {
      if (event.type !== 'background-output' && event.type !== 'background-status') return;

      if (event.type === 'background-status') {
        setProcesses(current => {
          const known = current.some(entry => entry.id === event.process.id);
          if (!known) addedDuringLoad.current.add(event.process.id);
          return known
            ? current.map(entry => (entry.id === event.process.id ? { ...entry, ...event.process } : entry))
            : [...current, { ...event.process, output: '' }];
        });
        return;
      }

      setProcesses(current =>
        current.map(entry => {
          if (entry.id !== event.processId) return entry;
          const next = entry.output + event.text;
          return { ...entry, output: next.length > MAX_PANEL_CHARS ? next.slice(-MAX_PANEL_CHARS) : next };
        })
      );
    },
  });

  const stop = useCallback(
    (processId: string) => {
      if (!sessionId) return;
      hostChat
        .stopBackgroundProcess(sessionId, processId)
        .catch(error => console.warn('Could not stop the background process', error));
    },
    [sessionId]
  );

  const moveToBackground = useCallback(
    async (callId: string): Promise<ChatMoveToBackgroundResult> => {
      if (!sessionId) return { ok: false, message: 'That command is no longer running.' };
      try {
        return await hostChat.moveCommandToBackground(sessionId, callId);
      } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : 'That command could not be moved.' };
      }
    },
    [sessionId]
  );

  /**
   * Clear the finished list.
   *
   * A view-only discard: main is not told, and nothing is signalled. The filter is on status
   * rather than on a set of ids the panel chose, so a task that is still running cannot be
   * dropped by a click that raced its own exit - the one way this control could ever lose
   * sight of a live process. Reopening the conversation asks main for the list again, so a
   * process that outlived the clear comes back.
   */
  const clearFinished = useCallback(() => {
    setProcesses(current => current.filter(entry => entry.status === 'running'));
  }, []);

  return {
    processes,
    running: processes.filter(entry => entry.status === 'running').length,
    stop,
    moveToBackground,
    clearFinished,
  };
}
