import type { AccountCampaignLink } from '@bike4mind/common';
import { CAMPAIGN_MIN_ACCOUNTS } from './campaignFacts';

type Neighbours = Map<string, Set<string>>;

const setupNeighbours = (links: readonly AccountCampaignLink[], within?: ReadonlySet<string>): Neighbours => {
  const neighbours: Neighbours = new Map();
  for (const { userIds, relationships } of links) {
    const [left, right] = userIds;
    if (!relationships.includes('lifecycle')) continue;
    if (within && !(within.has(left) && within.has(right))) continue;
    neighbours.set(left, (neighbours.get(left) ?? new Set()).add(right));
    neighbours.set(right, (neighbours.get(right) ?? new Set()).add(left));
  }
  return neighbours;
};

/**
 * The largest set of accounts that all ran the same setup steps at matching times, sorted; empty below
 * CAMPAIGN_MIN_ACCOUNTS. Every pair in it matched directly: the match is not transitive, so a chain
 * (A~B, B~C) is not a group, and separate pairs never add up. Read from a detection's stored pair links
 * (b4m-core/services/src/userService/accountCampaigns.ts), because its lifecycle evidence entry lists
 * everyone with any match. A record without links is unknown and yields nothing; one whose links were
 * cut to the stored cap can only yield a smaller group.
 */
export function matchedSetupGroup(
  links: readonly AccountCampaignLink[] | undefined,
  within?: ReadonlySet<string>
): string[] {
  const neighbours = setupNeighbours(links ?? [], within);
  const matches = (left: string, right: string) => neighbours.get(left)?.has(right) ?? false;
  let largest: string[] = [];

  // Bron-Kerbosch with a pivot. The stored link cap (maxStoredLinks) keeps the search small.
  const extend = (group: string[], candidates: string[], visited: string[]) => {
    if (group.length + candidates.length <= largest.length) return;
    if (candidates.length === 0) {
      largest = group;
      return;
    }
    const reach = (id: string) => candidates.filter(other => matches(id, other)).length;
    const pivot = [...candidates, ...visited].reduce((best, id) => (reach(id) > reach(best) ? id : best));
    let remaining = candidates;
    let done = visited;
    for (const id of candidates.filter(candidate => !matches(pivot, candidate))) {
      extend(
        [...group, id],
        remaining.filter(other => matches(id, other)),
        done.filter(other => matches(id, other))
      );
      remaining = remaining.filter(other => other !== id);
      done = [...done, id];
    }
  };
  extend([], [...neighbours.keys()].sort(), []);

  return largest.length >= CAMPAIGN_MIN_ACCOUNTS ? largest.sort() : [];
}
