import type { AgentView } from './roster';

/*
 * How decisions from a deep spawn tree read on the parent's surfaces (NeedsYouStrip, DecisionCard,
 * scene/SceneDialogue): their order, the path line and the "via" line. Free of React so each rule is tested alone.
 */

/** A path this long or longer (root included) folds its middle, so a deep agent's line still fits. */
const FOLD_FROM = 5;
const SEPARATOR = ' > ';

export type UrgencyRank = {
  /** 1 for a direct child of the root. */
  depth: number;
  /** ISO time the asker has been waiting since; earlier is more urgent. */
  waitingSince: string;
};

/**
 * Shallowest first, since a shallow agent blocks everything under it; then longest waiting. Ties keep
 * their input order, and anything with no rank goes last.
 */
export function byUrgency<T>(items: readonly T[], rankOf: (item: T) => UrgencyRank | undefined): T[] {
  return items
    .map((item, index) => ({ item, index, rank: rankOf(item) }))
    .sort((left, right) => {
      if (!left.rank || !right.rank) return (left.rank ? 0 : 1) - (right.rank ? 0 : 1) || left.index - right.index;
      return (
        left.rank.depth - right.rank.depth ||
        left.rank.waitingSince.localeCompare(right.rank.waitingSince) ||
        left.index - right.index
      );
    })
    .map(({ item }) => item);
}

/** The roster's own rank for a session's decisions: its depth, and its last update as when it began waiting. */
export function rosterRankOf(agents: readonly AgentView[]): (sessionId: string) => UrgencyRank | undefined {
  const byId = new Map(agents.map(agent => [agent.id, agent]));
  return sessionId => {
    const agent = byId.get(sessionId);
    return agent && { depth: agent.depth, waitingSince: agent.updatedAt };
  };
}

/** "root > child > grandchild", with the middle folded to an ellipsis from depth 4 down: "root > ... > parent > self". */
export function foldPath(path: readonly string[]): string {
  if (path.length < FOLD_FROM) return path.join(SEPARATOR);
  return [path[0], '\u2026', ...path.slice(-2)].join(SEPARATOR);
}

/**
 * The agents between the root and the asker, as "via Ada > Bo"; undefined for a direct child.
 * `chain` runs from the root's first agent down to the asker itself (spawnPathOf over the roster).
 */
export function viaLine(chain: readonly string[]): string | undefined {
  const between = chain.slice(0, -1);
  return between.length > 0 ? `via ${between.join(SEPARATOR)}` : undefined;
}
