import type { IpcMain } from 'electron';
import {
  normalizeDirectorSteps,
  sameDirectorSteps,
  withDirectorProduct,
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
  productionRefSchema,
  type ProductionDirectRequest,
  type ProductionDirectStart,
  type ProductionDirectState,
  type ProductionRef,
  type ProductionsResult,
} from '@shared/productions';
import { withSceneRatios } from './directPricing';
import { ProductionsError, requireLocalMediaSupport, type ProductionRead } from './ProductionsClient';
import { aspectsOf } from '../tools/productionLocal';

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
  return {
    state: (ref: ProductionRef): Promise<ProductionsResult<ProductionDirectState>> =>
      settle(async () => {
        const [composition, sessions, pricing, modes, voice, local, localImageBackend] = await Promise.all([
          deps.getProduction(ref.id),
          deps.listSessions(),
          deps.pricing(),
          deps.readModes?.(ref.id).catch(warned('read the saved step choices', {})),
          deps.readVoice?.(ref.id).catch(warned('read the saved voice', undefined)),
          deps.probeLocal?.().catch(warned('check the local generators', undefined)),
          deps.localImageBackend?.().catch(() => null),
        ]);
        const existing = directedSessionFor(sessions, ref.id);
        return {
          session: existing ? { sessionId: existing.id, title: existing.title } : null,
          brief: composition.brief.summary ?? '',
          template: composition.template,
          durationMs: composition.timeline.durationMs,
          steps: composition.directorSteps ?? {},
          pricing: withSceneRatios(pricing, aspectsOf(composition).length),
          ...(modes && Object.keys(modes).length > 0 ? { modes } : {}),
          ...(voice ? { voice } : {}),
          ...(local ? { local } : {}),
          ...(localImageBackend !== undefined && { localImageBackend }),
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
        const saveRemote = async () => {
          if (request.steps && !sameDirectorSteps(request.steps, composition.directorSteps)) {
            await deps.saveSteps(composition.id, normalizeDirectorSteps(request.steps));
          }
          if (kitChanged) await deps.saveBrandKit?.(composition.id, kit);
        };
        const saveLocal = async () => {
          if (modes) await deps.saveModes?.(composition.id, modes);
          if (request.voice && deps.saveVoice) await deps.saveVoice(composition.id, request.voice);
        };
        await Promise.all([saveRemote(), saveLocal()]);
        if (modes) void keepUsableModes(composition.id, modes);
        const session = await deps.createDirectedSession(composition.id, directSessionTitle(request.brief));
        const context = request.contextFileIds ?? [];
        const contextLine =
          context.length > 0
            ? `\nProduct context files (Files ids): ${context.join(', ')}. Use them for ideas for the shots.`
            : '';
        return {
          sessionId: session.id,
          prompt:
            buildDirectPrompt({ ...composition, brandKit: kit }, request.brief, request.productFileId ?? images[0]) +
            contextLine,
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
}
