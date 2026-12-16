import type { IpcMain } from 'electron';
import { normalizeDirectorSteps, sameDirectorSteps, type StudioCompositionResponse } from '@bike4mind/common';
import type { ChatSessionSummary } from '@shared/chat';
import { buildDirectPrompt, directSessionTitle } from '@shared/directPrompt';
import type { DirectPricing } from '@shared/directSteps';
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
import { ProductionsError } from './ProductionsClient';

/** What Direct needs from main; kept apart from the IPC so it is testable without Electron. */
export interface DirectDeps {
  /** The production as the server has it, or a ProductionsError (signed out, not enabled, not found). */
  getProduction(id: string): Promise<StudioCompositionResponse>;
  listSessions(): Promise<ChatSessionSummary[]>;
  createDirectedSession(productionId: string, title: string): Promise<ChatSessionSummary>;
  /** Saves the step choices; the production tools read them from the production on every call. */
  saveSteps(id: string, steps: Required<NonNullable<StudioCompositionResponse['directorSteps']>>): Promise<unknown>;
  pricing(): Promise<DirectPricing>;
  /** The key-frame backend local mode would use now, named for the dialog; null when none is usable. */
  localImageBackend?(): Promise<string | null>;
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
  return {
    state: (ref: ProductionRef): Promise<ProductionsResult<ProductionDirectState>> =>
      settle(async () => {
        const [composition, sessions, pricing, localImageBackend] = await Promise.all([
          deps.getProduction(ref.id),
          deps.listSessions(),
          deps.pricing(),
          deps.localImageBackend ? deps.localImageBackend().catch(() => null) : Promise.resolve(undefined),
        ]);
        const existing = directedSessionFor(sessions, ref.id);
        return {
          session: existing ? { sessionId: existing.id, title: existing.title } : null,
          brief: composition.brief.summary ?? '',
          template: composition.template,
          durationMs: composition.timeline.durationMs,
          steps: composition.directorSteps ?? {},
          pricing,
          ...(localImageBackend !== undefined && { localImageBackend }),
        };
      }),
    start: (request: ProductionDirectRequest): Promise<ProductionsResult<ProductionDirectStart>> =>
      settle(async () => {
        const composition = await deps.getProduction(request.id);
        if (request.steps && !sameDirectorSteps(request.steps, composition.directorSteps)) {
          await deps.saveSteps(composition.id, normalizeDirectorSteps(request.steps));
        }
        const session = await deps.createDirectedSession(composition.id, directSessionTitle(request.brief));
        return {
          sessionId: session.id,
          prompt: buildDirectPrompt(composition, request.brief, request.productFileId),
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
