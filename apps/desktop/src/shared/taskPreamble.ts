/**
 * Openings of the bracketed notes main prepends to a delegated agent's first prompt: worktreePreamble
 * and SHARED_CHECKOUT_PREAMBLE in main/chat/ChatService.ts. ChatService.promptPrefix.test.ts checks
 * that splitTaskPreamble still recognises both, so a reworded preamble fails there.
 */
const PREAMBLE_OPENINGS = [
  '[You are running in a git worktree made for this task: ',
  '[You are working in the same checkout as the conversation that started you,',
];

const PREAMBLE_END = ']\n\n';

/** The injected preamble and the task written after it, or null when the prompt carries none. */
export function splitTaskPreamble(content: string): { preamble: string; task: string } | null {
  if (!PREAMBLE_OPENINGS.some(opening => content.startsWith(opening))) return null;
  const end = content.indexOf(PREAMBLE_END);
  if (end < 0) return null;
  return { preamble: content.slice(0, end + 1), task: content.slice(end + PREAMBLE_END.length) };
}
