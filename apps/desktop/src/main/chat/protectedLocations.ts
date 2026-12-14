import { configFolderRoot, configFolders, type ProtectedRoot } from './permissions/protectedPlaces';
import { spellingsOf } from './tools/paths';

const warned = new Set<string>();

/** A folder to protect; a `configFolder` is matched entry by entry against the protected-places table. */
export type ProtectedLocation = string | { readonly configFolder: string };

const pathOf = (location: ProtectedLocation): string =>
  typeof location === 'string' ? location : location.configFolder;

/**
 * Folders that stay protected, each under its given, real and own spellings. Resolved on use and
 * retried on each later use until it resolves; only a resolution is kept.
 */
export class ProtectedLocations {
  private readonly resolved = new Map<string, readonly string[]>();
  private settled: readonly ProtectedRoot[] | null = null;
  private pending: readonly string[] = [];

  constructor(
    private readonly locations: readonly ProtectedLocation[],
    private readonly logger: { warn(message: string): void }
  ) {}

  /** Every spelling of the whole-tree locations known so far; an unresolved one contributes the spellings it has. */
  paths(): readonly string[] {
    return this.roots().filter((root): root is string => typeof root === 'string');
  }

  /** `paths`, and each spelling of a config folder as a root matched against the protected-places table. */
  roots(): readonly ProtectedRoot[] {
    if (this.settled) return this.settled;
    const all: ProtectedRoot[] = [];
    const seen = new Set<string>();
    const pending: string[] = [];
    for (const location of this.locations) {
      const path = pathOf(location);
      let spellings = this.resolved.get(path);
      if (!spellings) {
        const { known, resolved } = spellingsOf(path);
        spellings = known;
        if (resolved) {
          this.resolved.set(path, known);
        } else {
          pending.push(path);
          if (!warned.has(path)) {
            warned.add(path);
            this.logger.warn(`PROTECTED: cannot resolve ${path}; writes are refused until it resolves`);
          }
        }
      }
      for (const spelling of spellings) {
        const key = `${typeof location === 'string' ? 'tree' : 'config'}:${spelling}`;
        if (seen.has(key)) continue;
        seen.add(key);
        all.push(typeof location === 'string' ? spelling : configFolderRoot(spelling));
      }
    }
    this.pending = pending;
    if (pending.length === 0) this.settled = all;
    return all;
  }

  /** The locations still unresolved after a fresh attempt. Once empty, `paths` is fixed. */
  unresolved(): readonly string[] {
    this.roots();
    return this.pending;
  }
}

/** Folders no allow rule may cover. */
export function permissionProtectedLocations(
  userData: string,
  home: string,
  managedSettingsDir: string,
  logger: { warn(message: string): void }
): ProtectedLocations {
  // The configured Claude folder too: global skills load from it into every session's prompt.
  const claudeFolders = configFolders(home).map(configFolder => ({ configFolder }));
  return new ProtectedLocations([userData, ...claudeFolders, managedSettingsDir], logger);
}

/** Paths no tool may write, share or upload, and a sandboxed shell may not read; userData holds the auth vault. */
export function toolProtectedLocations(userData: string, logger: { warn(message: string): void }): ProtectedLocations {
  return new ProtectedLocations([userData], logger);
}
