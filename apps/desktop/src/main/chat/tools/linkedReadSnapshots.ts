import { linkedReadTargets, MAX_LINKED_READ_TARGETS, stillLinkedTargets } from './paths';

type SnapshotOptions = { protectedPaths: readonly string[]; home: string };

/**
 * The places links inside each allowed folder pointed at when the folder was first allowed in
 * this run, kept so a link that appears afterwards (an approved `ln -s`, a `git checkout`, another
 * program) never becomes a read grant nobody was shown. Later reads only re-check that each kept
 * target is still the same narrow real path; no folder is listed again.
 *
 * Kept for the life of the process: after a restart the folder is read once more, so a link
 * made in between is taken then. `refresh` rereads a folder at the moment the user allows it.
 */
export class LinkedReadSnapshots {
  private readonly byRoot = new Map<string, Promise<readonly string[]>>();

  constructor(private readonly options: () => SnapshotOptions) {}

  /** Linked read targets for `allowed` and `skillRoots`; `refresh` rereads `allowed` instead of using a kept snapshot. */
  async targets(
    allowed: readonly string[],
    skillRoots: readonly string[],
    { refresh = false }: { refresh?: boolean } = {}
  ): Promise<string[]> {
    const options = this.options();
    const skills = new Set(skillRoots);
    const roots = [...new Set([...allowed, ...skillRoots])];
    const stale = new Set(refresh ? allowed : []);
    const kept = roots.map(root => {
      const existing = this.byRoot.get(root);
      if (existing && !stale.has(root)) return existing;
      const scan = linkedReadTargets([root], { ...options, skillRoots: skills.has(root) ? [root] : [] }).catch(
        (): string[] => []
      );
      this.byRoot.set(root, scan);
      return scan;
    });
    const found = [...new Set((await Promise.all(kept)).flat())];
    const current = await stillLinkedTargets(found, roots, options);
    return current.sort().slice(0, MAX_LINKED_READ_TARGETS);
  }
}
