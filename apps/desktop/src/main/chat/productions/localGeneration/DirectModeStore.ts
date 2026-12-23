import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { DIRECT_LOCAL_STEPS, normalizeDirectStepModes, type DirectStepModes } from '@shared/directSteps';

// Production ids are ObjectIds; anything else in the file is dropped.
const PRODUCTION_ID = /^[a-f0-9]{24}$/;
const VOICE_ID = /^[a-z]{2}_[a-z0-9]+$/;
// Oldest choices go first past this, so the file stays small however many productions are directed.
const MAX_PRODUCTIONS = 500;

interface Entry {
  modes: DirectStepModes;
  voice?: string;
}

function parse(raw: unknown): Map<string, Entry> {
  const map = new Map<string, Entry>();
  if (!raw || typeof raw !== 'object') return map;
  for (const [id, value] of Object.entries(raw)) {
    if (!PRODUCTION_ID.test(id) || !value || typeof value !== 'object') continue;
    const record = value as Record<string, unknown>;
    const modes = normalizeDirectStepModes(
      Object.fromEntries(DIRECT_LOCAL_STEPS.map(step => [step, record[step]])) as DirectStepModes
    );
    const voice = typeof record.voice === 'string' && VOICE_ID.test(record.voice) ? record.voice : undefined;
    if (Object.keys(modes).length > 0 || voice) map.set(id, { modes, ...(voice ? { voice } : {}) });
  }
  return map;
}

/**
 * Each production's local/cloud choice per Direct step, and its Kokoro voice, kept on this computer: whether a step
 * can run locally depends on what this machine has installed, so the choice is not stored with the production on
 * the server.
 */
export class DirectModeStore {
  private loading: Promise<Map<string, Entry>> | null = null;
  private writing: Promise<unknown> = Promise.resolve();
  private unreadable = false;

  constructor(
    private readonly path: string,
    private readonly warn: (line: string) => void = () => undefined
  ) {}

  private load(): Promise<Map<string, Entry>> {
    this.loading ??= readFile(this.path, 'utf8')
      .then(text => parse(JSON.parse(text)))
      .catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          this.unreadable = true;
          this.warn(`DIRECT: could not read the saved step choices; the file is left as it is: ${String(error)}`);
        }
        return new Map<string, Entry>();
      });
    return this.loading;
  }

  async read(productionId: string): Promise<DirectStepModes> {
    return { ...((await this.load()).get(productionId)?.modes ?? {}) };
  }

  async readVoice(productionId: string): Promise<string | undefined> {
    return (await this.load()).get(productionId)?.voice;
  }

  /** Saves the modes; the production's voice, if any, is kept. */
  async write(productionId: string, modes: DirectStepModes): Promise<void> {
    const map = await this.load();
    const previous = map.get(productionId);
    const normalized = normalizeDirectStepModes(modes);
    map.delete(productionId);
    if (Object.keys(normalized).length > 0 || previous?.voice) {
      map.set(productionId, { modes: normalized, ...(previous?.voice ? { voice: previous.voice } : {}) });
    }
    await this.persist(map);
  }

  async writeVoice(productionId: string, voice: string): Promise<void> {
    if (!VOICE_ID.test(voice)) return;
    const map = await this.load();
    const previous = map.get(productionId);
    map.delete(productionId);
    map.set(productionId, { modes: previous?.modes ?? {}, voice });
    await this.persist(map);
  }

  private async persist(map: Map<string, Entry>): Promise<void> {
    while (map.size > MAX_PRODUCTIONS) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
    // Overwriting an unreadable file would lose every other production's choices; new ones last until restart.
    if (this.unreadable) return;
    const snapshot = JSON.stringify(
      Object.fromEntries(
        [...map].map(([id, entry]) => [id, { ...entry.modes, ...(entry.voice ? { voice: entry.voice } : {}) }])
      )
    );
    const next = this.writing.then(async () => {
      await mkdir(dirname(this.path), { recursive: true });
      await writeFile(`${this.path}.tmp`, snapshot, 'utf8');
      await rename(`${this.path}.tmp`, this.path);
    });
    this.writing = next.catch(() => undefined);
    await next;
  }
}
