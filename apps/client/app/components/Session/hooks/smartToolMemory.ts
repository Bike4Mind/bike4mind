import { create } from 'zustand';

import { COMPLEXITY_FORCING_TOOLS, type B4MLLMTools } from '@bike4mind/common';

/**
 * Smart-mode recommendations already offered in each session, kept in memory for the tab's
 * lifetime.
 *
 * The provider prompt cache is a prefix match that renders tools first, so a turn whose tool set
 * differs from the last one rewrites the cached tools, system prompt and history at the cache-write
 * rate instead of reading them back. A tool recommended once therefore keeps being offered for the
 * rest of the session, the same rule the server applies to its own auto-added tools
 * (resolveStickyAutoAddedTools in ChatCompletionProcess).
 *
 * COMPLEXITY_FORCING_TOOLS are not remembered: carried into later turns they would mark each of
 * them 'complex' (classifyQueryComplexity) and raise the thinking effort for the whole session.
 */
type SmartToolMemoryState = {
  bySession: Record<string, readonly B4MLLMTools[]>;
  /** Adds the rememberable `tools` to the session's memory and returns the session's full memory. */
  remember: (sessionId: string, tools: readonly B4MLLMTools[]) => readonly B4MLLMTools[];
};

export const useSmartToolMemory = create<SmartToolMemoryState>()((set, get) => ({
  bySession: {},
  remember: (sessionId, tools) => {
    const previous = get().bySession[sessionId] ?? [];
    const additions = tools.filter(tool => !COMPLEXITY_FORCING_TOOLS.has(tool) && !previous.includes(tool));
    if (additions.length === 0) return previous;
    const next = [...previous, ...additions];
    set(state => ({ bySession: { ...state.bySession, [sessionId]: next } }));
    return next;
  },
}));
