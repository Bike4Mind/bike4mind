import type { ChatMessage } from './chat';
import { typedText } from './threadRewind';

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

const CONTEXT_HEADING = /^(?:#{1,6}[ \t]+Context:?|Context:)[ \t]*\r?$/i;
const TASK_HEADING = /^(?:#{1,6}[ \t]+Task:?|Task:)[ \t]*\r?\n/i;
const BRIEF_SECTION =
  /^(?:#{1,6}[ \t]+.+|(?:Task|Outcome|Requirements|Acceptance criteria|Verification|Deliverables|Non-goals):[ \t]*\r?)$/i;

function splitDelegatedBrief(brief: string): { task: string; context: string } | null {
  const lines = brief.split('\n');
  let fence = '';
  let contextStart = -1;
  let contextEnd = lines.length;
  let contextLevel = 0;
  for (const [index, line] of lines.entries()) {
    const delimiter = line.match(/^ {0,3}(`{3,}|~{3,})/)?.[1];
    if (fence) {
      if (delimiter?.[0] === fence[0] && delimiter.length >= fence.length && line.trim() === delimiter) fence = '';
      continue;
    }
    if (delimiter) {
      fence = delimiter;
      continue;
    }
    const level = line.match(/^#+/)?.[0].length ?? 0;
    if (contextStart < 0 && CONTEXT_HEADING.test(line)) {
      contextStart = index;
      contextLevel = level;
    } else if (contextStart >= 0 && (contextLevel === 0 || level <= contextLevel) && BRIEF_SECTION.test(line)) {
      contextEnd = index;
      break;
    }
  }
  if (contextStart < 0) return null;
  const task = [lines.slice(0, contextStart).join('\n').trim(), lines.slice(contextEnd).join('\n').trim()]
    .filter(Boolean)
    .join('\n\n');
  const context = lines
    .slice(contextStart + 1, contextEnd)
    .join('\n')
    .trim();
  return task.replace(TASK_HEADING, '').trim() && context ? { task, context } : null;
}

export function delegatedTaskParts(message: ChatMessage): { task: string; context: string } {
  const { content } = message;
  if (message.skill) return { task: typedText(message), context: content };
  const workspace = splitTaskPreamble(content);
  const brief = workspace?.task ?? content;
  const split = splitDelegatedBrief(brief);
  return {
    task: (split?.task ?? brief).trim().replace(TASK_HEADING, '').trim(),
    context: [workspace?.preamble, split?.context].filter(Boolean).join('\n\n'),
  };
}

export function openingDelegatedTask(messages: readonly ChatMessage[], seedPrompt?: string): ChatMessage | undefined {
  const firstPrompt = messages.find(message => message.role === 'user' && !message.system && !message.boundary);
  if (!firstPrompt?.content.trim()) return undefined;
  if (firstPrompt.seed) return firstPrompt;
  // Conversations saved before the seed flag only have the task on the session origin.
  if (
    seedPrompt &&
    (splitTaskPreamble(firstPrompt.content)?.task ?? typedText(firstPrompt)).trim() === seedPrompt.trim()
  ) {
    return firstPrompt;
  }
  return undefined;
}
