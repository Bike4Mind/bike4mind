import type { IpcMain } from 'electron';
import {
  normalizeDirectorSteps,
  sameDirectorSteps,
  withDirectorProduct,
  type StudioCompositionBrief,
  type StudioCompositionResponse,
} from '@bike4mind/common';
import type { ChatSessionSummary } from '@shared/chat';
import { buildDirectPrompt, directSessionTitle } from '@shared/directPrompt';
import {
  localDirectSteps,
  normalizeDirectStepModes,
  usableDirectModes,
  type DirectLocalSteps,
  type DirectPricing,
  type DirectStepModes,
} from '@shared/directSteps';
import { IPC_CHANNELS } from '@shared/ipc';
import {
  productionDirectRequestSchema,
  productionDirectSaveSchema,
  productionRefSchema,
  type ProductionContextFile,
  type ProductionDirectRequest,
  type ProductionDirectSave,
  type ProductionDirectStart,
  type ProductionDirectState,
  type ProductionRef,
  type ProductionsResult,
} from '@shared/productions';
import { ProductionsError, requireLocalMediaSupport, type ProductionRead } from './ProductionsClient';

/** What Direct needs from main; kept apart from the IPC so it is testable without Electron. */
export interface DirectDeps {
  /** The production as the server has it, or a ProductionsError (signed out, not enabled, not found). */
  getProduction(id: string): Promise<ProductionRead>;
  listSessions(): Promise<ChatSessionSummary[]>;
  createDirectedSession(productionId: string, title: string): Promise<ChatSessionSummary>;
  /** Saves the step choices; the production tools read them from the production on every call. */
  saveSteps(id: string, steps: Required<NonNullable<StudioCompositionResponse['directorSteps']>>): Promise<unknown>;
  /** Saves the brand kit, so picked product images reach every shot. */
  saveBrandKit?(id: string, brandKit: StudioCompositionResponse['brandKit']): Promise<unknown>;
  pricing(): Promise<DirectPricing>;
  /** The key-frame backend local mode would use now, named for the dialog; null when none is usable. */
  localImageBackend?(): Promise<string | null>;
  /** The production's saved local/cloud choice per step, kept on this computer. Absent: every step is cloud. */
  readModes?(id: string): Promise<DirectStepModes>;
  saveModes?(id: string, modes: DirectStepModes): Promise<void>;
  /** The production's Kokoro voice for a local voiceover, kept on this computer. */
  readVoice?(id: string): Promise<string | undefined>;
  saveVoice?(id: string, voice: string): Promise<void>;
  /** Which steps a local generator can run on this computer (registry.ts probeLocalSteps). */
  probeLocal?(): Promise<DirectLocalSteps>;
  /** Replaces the brief whole, so callers pass it merged. */
  saveBrief?(id: string, brief: StudioCompositionBrief): Promise<unknown>;
  /** The product context files, kept on this computer. */
  readFiles?(id: string): Promise<ProductionContextFile[]>;
  saveFiles?(id: string, files: ProductionContextFile[]): Promise<void>;
  /** The brief the last run was started from, kept on this computer. */
  readDirectedBrief?(id: string): Promise<string | undefined>;
  saveDirectedBrief?(id: string, brief: string): Promise<void>;
  warn?(line: string): void;
}

async function settle<T>(work: () => Promise<T>): Promise<ProductionsResult<T>> {
  try {
    return { ok: true, value: await work() };
  } catch (error) {
    if (error instanceof ProductionsError) return { ok: false, error: { kind: error.kind, message: error.message } };
    return { ok: false, error: { kind: 'failed', message: error instanceof Error ? error.message : String(error) } };
  }
}

/** The newest unarchived session directing this production. */
export function directedSessionFor(sessions: readonly ChatSessionSummary[], productionId: string) {
  return (
    sessions
      .filter(session => session.productionId === productionId && !session.archived)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0] ?? null
  );
}

/** An ad's product images saved on the production. */
function savedProductIds({ template, brandKit, brief }: ProductionRead): string[] {
  if (template === 'short_film') return [];
  const ids = [...brandKit.productFileIds, ...(brief.productFileId ? [brief.productFileId] : [])];
  return [...new Set(ids)];
}

export function createDirect(deps: DirectDeps) {
  const warned =
    <T>(what: string, fallback: T) =>
    (error: unknown): T => {
      deps.warn?.(`DIRECT: could not ${what}: ${String(error)}`);
      return fallback;
    };
  // The turn start puts an unusable local step back on the cloud anyway (usableLocalModes), so the saved
  // choice is only narrowed here, after the session opens: a cold probe spawns the HyperFrames CLI.
  const keepUsableModes = async (id: string, modes: DirectStepModes): Promise<void> => {
    if (!deps.probeLocal || !deps.saveModes || localDirectSteps(modes).length === 0) return;
    const local = await deps.probeLocal().catch(warned('check the local generators', undefined));
    const usable = local ? usableDirectModes(modes, local) : {};
    if (localDirectSteps(usable).join() === localDirectSteps(modes).join()) return;
    await deps.saveModes(id, usable).catch(warned('save the step choices', undefined));
  };
  const saveSteps = async (composition: ProductionRead, steps: ProductionDirectSave['steps']) => {
    if (steps && !sameDirectorSteps(steps, composition.directorSteps)) {
      await deps.saveSteps(composition.id, normalizeDirectorSteps(steps));
    }
  };
  const removeProduct = async ({ id, brandKit, brief }: ProductionRead, fileId: string) => {
    if (brandKit.productFileIds.includes(fileId)) {
      const productFileIds = brandKit.productFileIds.filter(other => other !== fileId);
      await deps.saveBrandKit?.(id, { ...brandKit, productFileIds });
    }
    if (brief.productFileId === fileId) {
      const { productFileId: _removed, ...rest } = brief;
      await deps.saveBrief?.(id, rest);
    }
  };
  // Shots made before this computer remembered a brief belong to the saved one, read before any later edit.
  const seedDirectedBrief = async ({ id, shots, brief }: ProductionRead) => {
    if (!brief.summary || !shots?.length || !deps.readDirectedBrief) return;
    if ((await deps.readDirectedBrief(id)) === undefined) await deps.saveDirectedBrief?.(id, brief.summary);
  };
  return {
    save: (request: ProductionDirectSave): Promise<ProductionsResult<null>> =>
      settle(async () => {
        const { id, brief, steps, voice, files, removeProductId } = request;
        const modes = request.modes && normalizeDirectStepModes(request.modes);
        const local = !!modes && localDirectSteps(modes).length > 0;
        if (brief !== undefined || steps || removeProductId || local) {
          let composition = await deps.getProduction(id);
          if (brief !== undefined && brief !== (composition.brief.summary ?? '')) {
            const { summary: _previous, ...rest } = composition.brief;
            const next = brief ? { ...rest, summary: brief } : rest;
            await deps.saveBrief?.(id, next);
            composition = { ...composition, brief: next };
          }
          if (local) requireLocalMediaSupport(composition);
          await saveSteps(composition, steps);
          if (removeProductId) await removeProduct(composition, removeProductId);
        }
        if (modes) await deps.saveModes?.(id, modes);
        if (voice) await deps.saveVoice?.(id, voice);
        if (files) await deps.saveFiles?.(id, files);
        return null;
      }),
    state: (ref: ProductionRef): Promise<ProductionsResult<ProductionDirectState>> =>
      settle(async () => {
        const [composition, sessions, pricing, modes, voice, local, localImageBackend, files] = await Promise.all([
          deps.getProduction(ref.id),
          deps.listSessions(),
          deps.pricing(),
          deps.readModes?.(ref.id).catch(warned('read the saved step choices', {})),
          deps.readVoice?.(ref.id).catch(warned('read the saved voice', undefined)),
          deps.probeLocal?.().catch(warned('check the local generators', undefined)),
          deps.localImageBackend?.().catch(() => null),
          deps.readFiles?.(ref.id).catch(warned('read the saved context files', [])),
        ]);
        await seedDirectedBrief(composition).catch(warned('remember the brief', undefined));
        const productFileIds = savedProductIds(composition);
        // An image once put on the production and since removed there is gone from the context too.
        const context = (files ?? []).filter(file => !file.saved || productFileIds.includes(file.fileId));
        const existing = directedSessionFor(sessions, ref.id);
        return {
          session: existing ? { sessionId: existing.id, title: existing.title } : null,
          brief: composition.brief.summary ?? '',
          template: composition.template,
          durationMs: composition.timeline.durationMs,
          steps: composition.directorSteps ?? {},
          pricing,
          ...(modes && Object.keys(modes).length > 0 ? { modes } : {}),
          ...(voice ? { voice } : {}),
          ...(local ? { local } : {}),
          ...(localImageBackend !== undefined && { localImageBackend }),
          ...(productFileIds.length > 0 ? { productFileIds } : {}),
          ...(context.length > 0 ? { files: context } : {}),
        };
      }),
    start: (request: ProductionDirectRequest): Promise<ProductionsResult<ProductionDirectStart>> =>
      settle(async () => {
        const composition = await deps.getProduction(request.id);
        const modes = request.modes && deps.saveModes ? normalizeDirectStepModes(request.modes) : undefined;
        if (modes && localDirectSteps(modes).length > 0) requireLocalMediaSupport(composition);
        const images = request.productFileIds ?? [];
        let kit = composition.brandKit;
        let kitChanged = false;
        if (composition.template !== 'short_film' && images.length > 0 && deps.saveBrandKit) {
          const productFileIds = images.reduce(
            (ids, id) => withDirectorProduct(ids, id),
            composition.brandKit.productFileIds
          );
          if (productFileIds.join() !== composition.brandKit.productFileIds.join()) {
            kit = { ...composition.brandKit, productFileIds };
            kitChanged = true;
          }
        }
        const directedBrief = await deps
          .readDirectedBrief?.(composition.id)
          .catch(warned('read the last directed brief', undefined));
        const summary = request.brief.trim();
        const saveRemote = async () => {
          if (summary !== (composition.brief.summary ?? '')) {
            await deps.saveBrief?.(composition.id, { ...composition.brief, summary });
          }
          await saveSteps(composition, request.steps);
          if (kitChanged) await deps.saveBrandKit?.(composition.id, kit);
        };
        const saveLocal = async () => {
          if (modes) await deps.saveModes?.(composition.id, modes);
          if (request.voice && deps.saveVoice) await deps.saveVoice(composition.id, request.voice);
        };
        await Promise.all([saveRemote(), saveLocal()]);
        if (modes) void keepUsableModes(composition.id, modes);
        const session = await deps.createDirectedSession(composition.id, directSessionTitle(request.brief));
        const remember = async () => {
          await deps.saveDirectedBrief?.(composition.id, summary);
          if (images.length === 0 || !deps.readFiles) return;
          const files = await deps.readFiles(composition.id);
          await deps.saveFiles?.(
            composition.id,
            files.map(file => (images.includes(file.fileId) ? { ...file, saved: true } : file))
          );
        };
        await remember().catch(warned('remember this run', undefined));
        const context = request.contextFileIds ?? [];
        const contextLine =
          context.length > 0
            ? `\nProduct context files (Files ids): ${context.join(', ')}. Use them for ideas for the shots.`
            : '';
        return {
          sessionId: session.id,
          prompt:
            buildDirectPrompt(
              { ...composition, brandKit: kit },
              request.brief,
              request.productFileId ?? images[0],
              directedBrief
            ) + contextLine,
        };
      }),
  };
}

export function registerDirect(ipc: Pick<IpcMain, 'handle'>, deps: DirectDeps): void {
  const direct = createDirect(deps);
  ipc.handle(IPC_CHANNELS.productionsDirectState, (_event, raw: unknown) =>
    direct.state(productionRefSchema.parse(raw))
  );
  ipc.handle(IPC_CHANNELS.productionsDirectStart, (_event, raw: unknown) =>
    direct.start(productionDirectRequestSchema.parse(raw))
  );
  ipc.handle(IPC_CHANNELS.productionsDirectSave, (_event, raw: unknown) =>
    direct.save(productionDirectSaveSchema.parse(raw))
  );
}
