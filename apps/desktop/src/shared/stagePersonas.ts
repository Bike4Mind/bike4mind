import { assignPersonas, type AgentPersona, type PersonaSubject } from './agentPersona';
import type { ChatSessionSummary } from './chat';
import { descendantsOf, type SpawnedSession } from './spawnTree';

/** An agent's title as the stage shows it; the roster and personasUnder must agree on it. */
export function agentTitle(session: Pick<ChatSessionSummary, 'title'>): string {
  return session.title.trim() || 'Untitled agent';
}

export function personaSubjectOf(session: SpawnedSession): PersonaSubject {
  return {
    id: session.id,
    createdAt: session.createdAt,
    title: agentTitle(session),
    seedPrompt: session.origin.seedPrompt,
  };
}

/**
 * The scene names the stage gives every agent under `rootId`, from the same subjects buildRoster
 * hands it (see roster.test.ts), so main can name agents without a roster.
 */
export function personasUnder(sessions: readonly ChatSessionSummary[], rootId: string): Map<string, AgentPersona> {
  return assignPersonas(descendantsOf(sessions, rootId).map(({ session }) => personaSubjectOf(session)));
}
