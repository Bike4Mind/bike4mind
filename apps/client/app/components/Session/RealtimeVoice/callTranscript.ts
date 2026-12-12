import { api } from '@client/app/contexts/ApiContext';
import { randomUuid, type IChatHistoryItem } from '@bike4mind/common';
import { addAgentLine, addPause, addUserLine, applyCorrection, type VoiceTurn } from './realtimeTurns';
import { createTurnWriter } from './turnWriter';

type SavedTurnListener = (sessionId: string, quest: IChatHistoryItem) => void;
const savedTurnListeners = new Set<SavedTurnListener>();

/** Hears every exchange the server saves, so the open chat can show it without a refetch. */
export function onRealtimeTurnSaved(listener: SavedTurnListener): () => void {
  savedTurnListeners.add(listener);
  return () => {
    savedTurnListeners.delete(listener);
  };
}

/** A live call's transcript: it turns the provider's lines into exchanges saved to the notebook. */
export interface CallTranscript {
  user: (text: string) => void;
  /** The caller stayed silent; nothing is saved until the agent speaks. */
  pause: () => void;
  agent: (text: string) => void;
  correct: (original: string, corrected: string) => void;
}

export function createCallTranscript(sessionId: string): CallTranscript {
  let turns: VoiceTurn[] = [];
  const writer = createTurnWriter(async turn => {
    const res = await api.post<{ quest: IChatHistoryItem }>(`/api/voice/realtime/sessions/${sessionId}/turns`, {
      turnId: turn.id,
      prompt: turn.prompt,
      reply: turn.reply,
    });
    savedTurnListeners.forEach(listener => listener(sessionId, res.data.quest));
  });
  const apply = (change: { turns: VoiceTurn[]; turn: VoiceTurn } | null) => {
    if (!change) return;
    turns = change.turns;
    writer.write(change.turn);
  };
  return {
    user: text => apply(addUserLine(turns, text, randomUuid())),
    pause: () => {
      turns = addPause(turns, randomUuid());
    },
    agent: text => apply(addAgentLine(turns, text, randomUuid())),
    correct: (original, corrected) => apply(applyCorrection(turns, original, corrected)),
  };
}
