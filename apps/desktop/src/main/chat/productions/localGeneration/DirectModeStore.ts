import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { DIRECT_LOCAL_STEPS, normalizeDirectStepModes, type DirectStepModes } from '@shared/directSteps';

// Production ids are ObjectIds; anything else in the file is dropped.
const PRODUCTION_ID = /^[a-f0-9]{24}$/;
// Oldest choices go first past this, so the file stays small however many productions are directed.
const MAX_PRODUCTIONS = 500;

function parse(raw: unknown): Map<string, DirectStepModes> {
  const map = new Map<string, DirectStepModes>();
  if (!raw || typeof raw !== 'object') return map;
  for (const [id, value] of Object.entries(raw)) {
    if (!PRODUCTION_ID.test(id) || !value || typeof value !== 'object') continue;
    const modes = normalizeDirectStepModes(
      Object.fromEntries(
        DIRECT_LOCAL_STEPS.map(step => [step, (value as Record<string, unknown>)[step]])
      ) as DirectStepModes
    );
    if (Object.keys(modes).length > 0) map.set(id, modes);
  }
  return map;
}

/**
 * Each production's local/cloud choice per Direct step, kept on this computer: whether a step can run locally
 * depends on what this machine has installed, so the choice is not stored with the production on the server.
 */
export class DirectModeStore {
  private loading: Promise<Map<string, DirectStepModes>> | null = null;
  private writing: Promise<unknown> = Promise.resolve();
  private unreadable = false;

  constructor(
    private readonly path: string,
    private readonly warn: (line: string) => void = () => undefined
  ) {}

  private load(): Promise<Map<string, DirectStepModes>> {
    this.loading ??= readFile(this.path, 'utf8')
      .then(text => parse(JSON.parse(text)))
      .catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          this.unreadable = true;
          this.warn(`DIRECT: could not read the saved step choices; the file is left as it is: ${String(error)}`);
        }
        return new Map<string, DirectStepModes>();
      });
    return this.loading;
  }

  async read(productionId: string): Promise<DirectStepModes> {
    return { ...((await this.load()).get(productionId) ?? {}) };
  }

  async write(productionId: string, modes: DirectStepModes): Promise<void> {
    const map = await this.load();
    const normalized = normalizeDirectStepModes(modes);
    map.delete(productionId);
    if (Object.keys(normalized).length > 0) map.set(productionId, normalized);
    while (map.size > MAX_PRODUCTIONS) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
    // Overwriting an unreadable file would lose every other production's choices; new ones last until restart.
    if (this.unreadable) return;
    const snapshot = JSON.stringify(Object.fromEntries(map));
    const next = this.writing.then(async () => {
      await mkdir(dirname(this.path), { recursive: true });
      await writeFile(`${this.path}.tmp`, snapshot, 'utf8');
      await rename(`${this.path}.tmp`, this.path);
    });
    this.writing = next.catch(() => undefined);
    await next;
  }
}
