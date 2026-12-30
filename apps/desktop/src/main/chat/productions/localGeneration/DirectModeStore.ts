import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { DIRECT_LOCAL_STEPS, normalizeDirectStepModes, type DirectStepModes } from '@shared/directSteps';
import { PRODUCTION_TEMPLATE_IDS, type ProductionTemplateId } from '@shared/productionTemplates';
import { productionContextFileSchema, type ProductionContextFile } from '@shared/productions';

// Production ids are ObjectIds; anything else in the file is dropped.
const PRODUCTION_ID = /^[a-f0-9]{24}$/;
const VOICE_ID = /^[a-z]{2}_[a-z0-9]+$/;
// Oldest choices go first past this, so the file stays small however many productions are directed.
const MAX_PRODUCTIONS = 500;

interface Entry {
  modes: DirectStepModes;
  voice?: string;
  look?: ProductionTemplateId;
  files?: ProductionContextFile[];
  /** The brief the last Direct run was started from. */
  directedBrief?: string;
}

const isEmpty = (entry: Entry): boolean =>
  Object.keys(entry.modes).length === 0 &&
  !entry.voice &&
  !entry.look &&
  !entry.files?.length &&
  entry.directedBrief === undefined;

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
    const look = PRODUCTION_TEMPLATE_IDS.find(known => known === record.look);
    const files = productionContextFileSchema.array().safeParse(record.files).data;
    const entry: Entry = {
      modes,
      ...(voice ? { voice } : {}),
      ...(look ? { look } : {}),
      ...(files?.length ? { files } : {}),
      ...(typeof record.directedBrief === 'string' ? { directedBrief: record.directedBrief } : {}),
    };
    if (!isEmpty(entry)) map.set(id, entry);
  }
  return map;
}

/**
 * What Direct remembers about each production on this computer: the local/cloud choice per step and the Kokoro voice
 * (whether a step can run locally depends on what is installed here), the look, the product context files and the
 * brief last directed.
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

  async readLook(productionId: string): Promise<ProductionTemplateId | undefined> {
    const entries = await this.load();
    this.requireReadableLook();
    return entries.get(productionId)?.look;
  }

  async readFiles(productionId: string): Promise<ProductionContextFile[]> {
    return [...((await this.load()).get(productionId)?.files ?? [])];
  }

  async readDirectedBrief(productionId: string): Promise<string | undefined> {
    return (await this.load()).get(productionId)?.directedBrief;
  }

  /** Saves the modes; the production's other entries are kept, as by every write here. */
  async write(productionId: string, modes: DirectStepModes): Promise<void> {
    await this.update(productionId, { modes: normalizeDirectStepModes(modes) });
  }

  async writeVoice(productionId: string, voice: string): Promise<void> {
    if (VOICE_ID.test(voice)) await this.update(productionId, { voice });
  }

  /** Null clears it. */
  async writeLook(productionId: string, look: ProductionTemplateId | null): Promise<void> {
    await this.update(productionId, { look: look ?? undefined });
  }

  async writeFiles(productionId: string, files: ProductionContextFile[]): Promise<void> {
    await this.update(productionId, { files });
  }

  async writeDirectedBrief(productionId: string, directedBrief: string): Promise<void> {
    await this.update(productionId, { directedBrief });
  }

  private requireReadableLook(): void {
    if (this.unreadable) throw new Error('Saved video templates could not be read on this computer.');
  }

  private async update(productionId: string, patch: Partial<Entry>): Promise<void> {
    const next = this.writing.then(async () => {
      const entries = new Map(await this.load());
      if (Object.hasOwn(patch, 'look')) this.requireReadableLook();
      const entry: Entry = { modes: {}, ...entries.get(productionId), ...patch };
      entries.delete(productionId);
      if (!isEmpty(entry)) entries.set(productionId, entry);
      await this.persist(entries);
      this.loading = Promise.resolve(entries);
    });
    this.writing = next.catch(() => undefined);
    await next;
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
      Object.fromEntries([...map].map(([id, { modes, ...rest }]) => [id, { ...modes, ...rest }]))
    );
    await mkdir(dirname(this.path), { recursive: true });
    await writeFile(`${this.path}.tmp`, snapshot, 'utf8');
    await rename(`${this.path}.tmp`, this.path);
  }
}
