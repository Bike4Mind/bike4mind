import type { StreamedChatCompletionAction } from '@bike4mind/common';
import type { z } from 'zod';
import { isTerminalQuestStatus } from '@client/app/hooks/chatCompletionState';

export type ChatFrame = z.infer<typeof StreamedChatCompletionAction>;
type SavedQuest = NonNullable<ChatFrame['quest']>;

/** The server saves a running reply every 10s (STREAMING_HEARTBEAT_INTERVAL_MS), so a faster read finds nothing new. */
export const RUNNING_LOAD_INTERVAL_MS = 10_000;
/** The closing frame can be sent just before the final save lands. */
export const TERMINAL_RETRY_DELAYS_MS = [500, 1_500, 3_000];

interface QuestLoads {
  lastRunningLoadAt: number;
  loadingRunning: boolean;
  /** The newest terminal frame while its saved message is loading. */
  terminalFrame: ChatFrame | null;
  /** Bumped by a terminal frame, so a load begun before it cannot put the reply back to running. */
  generation: number;
}

/**
 * Takes every chat frame, and fills in those the server sent without their content because it was over the socket limit
 * (`contentOmitted`, set by fitFrame in b4m-core/utils/src/ws). A running frame is dispatched as it
 * is, and the partial reply follows from the saved message; a terminal frame waits for the saved
 * message, so every listener sees one complete final frame.
 */
export class OmittedContentLoader {
  private readonly quests = new Map<string, QuestLoads>();

  constructor(
    private readonly deps: {
      load(sessionId: string, questId: string): Promise<unknown>;
      dispatch(frame: ChatFrame): void;
    }
  ) {}

  accept(frame: ChatFrame): void {
    const { id, sessionId, status } = frame.quest ?? {};
    if (!frame.contentOmitted) {
      const loads = id && isTerminalQuestStatus(status) ? this.quests.get(id) : undefined;
      if (loads) loads.generation += 1;
      return this.deps.dispatch(frame);
    }
    if (!id || !sessionId) return this.deps.dispatch(frame);

    const loads = this.loadsFor(id);
    if (!isTerminalQuestStatus(status)) {
      this.deps.dispatch(frame);
      void this.loadRunning(frame, sessionId, id, loads);
      return;
    }
    loads.generation += 1;
    const alreadyLoading = loads.terminalFrame !== null;
    loads.terminalFrame = frame;
    if (!alreadyLoading) void this.loadTerminal(sessionId, id, loads);
  }

  private loadsFor(questId: string): QuestLoads {
    const existing = this.quests.get(questId);
    if (existing) return existing;
    const created = { lastRunningLoadAt: -Infinity, loadingRunning: false, terminalFrame: null, generation: 0 };
    this.quests.set(questId, created);
    return created;
  }

  private async loadRunning(frame: ChatFrame, sessionId: string, questId: string, loads: QuestLoads): Promise<void> {
    if (loads.loadingRunning || Date.now() - loads.lastRunningLoadAt < RUNNING_LOAD_INTERVAL_MS) return;
    loads.loadingRunning = true;
    loads.lastRunningLoadAt = Date.now();
    const { generation } = loads;
    const saved = await this.loadSaved(sessionId, questId);
    loads.loadingRunning = false;
    if (saved && loads.generation === generation) this.deps.dispatch(withContent(frame, saved));
  }

  private async loadTerminal(sessionId: string, questId: string, loads: QuestLoads): Promise<void> {
    let loadingFor = loads.terminalFrame;
    let saved = await this.loadSaved(sessionId, questId);
    for (const delay of TERMINAL_RETRY_DELAYS_MS) {
      // Stop marks the message stopped before its last text is saved; the frame sent after that save asks for another read.
      if (isTerminalQuestStatus(saved?.status) && loads.terminalFrame === loadingFor) break;
      await new Promise(resolve => setTimeout(resolve, delay));
      loadingFor = loads.terminalFrame;
      saved = await this.loadSaved(sessionId, questId);
    }
    const frame = loads.terminalFrame;
    loads.terminalFrame = null;
    if (!frame) return;
    // Without the saved message the bare frame still ends the turn, and its listener refetches the list.
    this.deps.dispatch(saved && isTerminalQuestStatus(saved.status) ? withContent(frame, saved) : frame);
  }

  private async loadSaved(sessionId: string, questId: string): Promise<SavedQuest | null> {
    try {
      return (await this.deps.load(sessionId, questId)) as SavedQuest | null;
    } catch (error) {
      console.warn('[WebSocket] Could not load a message too large for its frame:', error);
      return null;
    }
  }
}

function withContent({ contentOmitted: _omitted, ...frame }: ChatFrame, saved: SavedQuest): ChatFrame {
  return { ...frame, quest: { ...saved, ...frame.quest } };
}
