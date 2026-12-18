import { api } from '@client/app/contexts/ApiContext';

const MEMORY_URL = '/api/voice/realtime/memory';

const NOTE_HEADER =
  'What the caller has saved about themselves in Bike4Mind. Use it naturally when it helps. ' +
  'Do not read it out as a list and do not mention this note unless asked.';

/** The facts to give the agent as a call starts. Never rejects: a call goes on without them. */
export async function fetchCallerMemory(sessionId?: string): Promise<string[]> {
  try {
    const { data } = await api.post<{ facts?: unknown }>(MEMORY_URL, sessionId ? { sessionId } : {});
    return Array.isArray(data?.facts) ? data.facts.filter((fact): fact is string => typeof fact === 'string') : [];
  } catch {
    return [];
  }
}

/** The context update that carries the facts, or null when there is nothing to tell. */
export function callerMemoryNote(facts: readonly string[]): string | null {
  // One line per fact: a line break inside one would read as a new entry.
  const lines = facts.map(fact => fact.replace(/\s+/g, ' ').trim()).filter(Boolean);
  return lines.length ? [NOTE_HEADER, ...lines.map(line => `- ${line}`)].join('\n') : null;
}
