/** One exchange of a realtime call, saved as one chat message: what the caller said and the agent's answer. */
export interface VoiceTurn {
  id: string;
  prompt: string;
  reply: string;
}

const join = (a: string, b: string) => (a ? `${a} ${b}` : b);

/**
 * Adds a caller line. It opens a new exchange once the agent has answered; before that it belongs
 * to the open one, so a pause mid-thought does not split the question.
 */
export function addUserLine(turns: VoiceTurn[], text: string, newId: string): { turns: VoiceTurn[]; turn: VoiceTurn } {
  const line = text.trim();
  const last = turns[turns.length - 1];
  if (last && !last.reply) {
    const turn = { ...last, prompt: join(last.prompt, line) };
    return { turns: [...turns.slice(0, -1), turn], turn };
  }
  const turn = { id: newId, prompt: line, reply: '' };
  return { turns: [...turns, turn], turn };
}

/** Adds an agent line to the open exchange; an agent that speaks first opens one with no prompt. */
export function addAgentLine(turns: VoiceTurn[], text: string, newId: string): { turns: VoiceTurn[]; turn: VoiceTurn } {
  const line = text.trim();
  const last = turns[turns.length - 1];
  if (!last) {
    const turn = { id: newId, prompt: '', reply: line };
    return { turns: [turn], turn };
  }
  const turn = { ...last, reply: join(last.reply, line) };
  return { turns: [...turns.slice(0, -1), turn], turn };
}

/** Marks a silence, so the agent's check-in after it opens its own exchange rather than joining the last answer. */
export function addPause(turns: VoiceTurn[], newId: string): VoiceTurn[] {
  const last = turns[turns.length - 1];
  return last && !last.reply ? turns : [...turns, { id: newId, prompt: '', reply: '' }];
}

/**
 * Cuts an answer back to what the caller heard before interrupting. The provider sends the whole
 * answer up front and the correction afterwards, by which time the caller may have spoken again.
 */
export function applyCorrection(
  turns: VoiceTurn[],
  original: string,
  corrected: string
): { turns: VoiceTurn[]; turn: VoiceTurn } | null {
  const from = original.trim();
  if (!from) return null;
  for (let i = turns.length - 1; i >= Math.max(0, turns.length - 2); i--) {
    const at = turns[i].reply.lastIndexOf(from);
    if (at < 0) continue;
    const reply = `${turns[i].reply.slice(0, at)}${corrected.trim()}`.trim();
    const turn = { ...turns[i], reply };
    return { turns: [...turns.slice(0, i), turn, ...turns.slice(i + 1)], turn };
  }
  return null;
}
