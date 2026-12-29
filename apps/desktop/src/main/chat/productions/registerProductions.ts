import type { IpcMain, WebContents } from 'electron';
import { IPC_CHANNELS } from '@shared/ipc';
import {
  productionAssetRefSchema,
  productionCreateSchema,
  productionFileRefSchema,
  productionLocalExportRefSchema,
  productionRefSchema,
  productionRenameSchema,
  productionRenderRequestSchema,
  productionReorderSchema,
  productionsListRequestSchema,
  productionBrandKitUpdateSchema,
  productionBriefUpdateSchema,
  productionLibraryImagesRequestSchema,
} from '@shared/productions';
import {
  productionActionRequestSchema,
  productionSaveShotsSchema,
  productionSaveTimelineSchema,
  productionVariationSchema,
} from '@shared/productions';
import type { AuthService } from '../../auth/AuthService';
import type { SessionStore } from '../SessionStore';
import type { MediaStore } from '../media/MediaStore';
import type { ProductionMediaForScope } from './ProductionMediaStore';
import { MediaApiClient } from '../media/MediaApiClient';
import { pickAndUploadImage } from '../media/uploadPickedImage';
import { addContextPaths, pickContextPaths } from '../media/uploadPickedContext';
import { getLinkedFolder, setLinkedFolder } from './linkedFolder';
import { productionContextRequestSchema, productionProjectImportSchema } from '@shared/productions';
import type {
  ProductionContextAdded,
  ProductionProjectImported,
  ProductionProjectScan,
  ProductionUploadedImage,
  ProductionsResult,
} from '@shared/productions';
import { ProductionsClient } from './ProductionsClient';
import { ProductionsService, type ProductionsDeps } from './ProductionsService';
import { captureProjectPage } from './projectCapture';
import { importProject, projectScanFor } from './projectImport';
import { getProjectRefs } from './projectRefs';

const failed = (error: unknown) => ({
  ok: false as const,
  error: { kind: 'failed' as const, message: error instanceof Error ? error.message : String(error) },
});

/* --- Shots board and timeline editing --- */

function registerProductionEditing(ipc: IpcMain, service: ProductionsService): void {
  ipc.handle(IPC_CHANNELS.productionsEditor, (_event, raw: unknown) => service.editor(productionRefSchema.parse(raw)));
  ipc.handle(IPC_CHANNELS.productionsSaveTimeline, (_event, raw: unknown) =>
    service.saveTimeline(productionSaveTimelineSchema.parse(raw))
  );
  ipc.handle(IPC_CHANNELS.productionsSaveShots, (_event, raw: unknown) =>
    service.saveShots(productionSaveShotsSchema.parse(raw))
  );
  ipc.handle(IPC_CHANNELS.productionsAction, (_event, raw: unknown) =>
    service.action(productionActionRequestSchema.parse(raw))
  );
  ipc.handle(IPC_CHANNELS.productionsVariation, (_event, raw: unknown) =>
    service.variation(productionVariationSchema.parse(raw))
  );
  ipc.handle(IPC_CHANNELS.productionsAsset, (_event, raw: unknown) =>
    service.asset(productionAssetRefSchema.parse(raw))
  );
  ipc.handle(IPC_CHANNELS.productionsSpeechScript, (_event, raw: unknown) =>
    service.speechScript(productionFileRefSchema.parse(raw))
  );
}

/** The Studio place's Productions tab IPC. Every request is parsed before it reaches the service. */
export function registerProductions(deps: {
  ipc: IpcMain;
  sessions: SessionStore;
  media: MediaStore;
  productionMedia?: ProductionMediaForScope;
  productionMediaScope?: () => string | null;
  warn?: (message: string) => void;
  auth: AuthService;
  reveal?: (path: string) => void;
  localExports?: ProductionsDeps['localExports'];
  /** Where to save a copy of an export, or null when the user cancelled. */
  pickExportPath?: (sender: WebContents, fileName: string) => Promise<string | null>;
}): ProductionsService {
  const { sessions, auth, ipc } = deps;
  const service = new ProductionsService({
    connection: () => {
      const scope = sessions.scopeKey();
      const api = auth.getSessionBoundApiClient();
      return scope && api ? { scope, productions: new ProductionsClient(api), files: new MediaApiClient(api) } : null;
    },
    media: deps.media,
    productionMedia: deps.productionMedia,
    productionMediaScope: deps.productionMediaScope,
    warn: deps.warn,
    localExports: deps.localExports,
    ...(deps.reveal ? { reveal: deps.reveal } : {}),
  });
  ipc.handle(IPC_CHANNELS.productionsList, (_event, raw: unknown) =>
    service.list(productionsListRequestSchema.parse(raw))
  );
  ipc.handle(IPC_CHANNELS.productionsGet, (_event, raw: unknown) => service.get(productionRefSchema.parse(raw)));
  ipc.handle(IPC_CHANNELS.productionsCreate, (_event, raw: unknown) =>
    service.create(productionCreateSchema.parse(raw))
  );
  ipc.handle(IPC_CHANNELS.productionsDelete, (_event, raw: unknown) => service.remove(productionRefSchema.parse(raw)));
  ipc.handle(IPC_CHANNELS.productionsPoster, (_event, raw: unknown) => service.poster(productionRefSchema.parse(raw)));
  ipc.handle(IPC_CHANNELS.productionsRename, (_event, raw: unknown) =>
    service.rename(productionRenameSchema.parse(raw))
  );
  ipc.handle(IPC_CHANNELS.productionsReorder, (_event, raw: unknown) =>
    service.reorder(productionReorderSchema.parse(raw))
  );
  ipc.handle(IPC_CHANNELS.productionsRenders, (_event, raw: unknown) =>
    service.renders(productionRefSchema.parse(raw))
  );
  ipc.handle(IPC_CHANNELS.productionsRender, (_event, raw: unknown) =>
    service.render(productionRenderRequestSchema.parse(raw))
  );
  ipc.handle(IPC_CHANNELS.productionsMedia, (_event, raw: unknown) =>
    service.media(productionFileRefSchema.parse(raw))
  );
  ipc.handle(IPC_CHANNELS.productionsReveal, (_event, raw: unknown) =>
    service.reveal(productionFileRefSchema.parse(raw))
  );
  ipc.handle(IPC_CHANNELS.productionsCancelLocalExport, (_event, raw: unknown) =>
    service.cancelLocalExport(productionLocalExportRefSchema.parse(raw))
  );
  ipc.handle(IPC_CHANNELS.productionsRevealLocalExport, (_event, raw: unknown) =>
    service.revealLocalExport(productionLocalExportRefSchema.parse(raw))
  );
  ipc.handle(IPC_CHANNELS.productionsSaveLocalExport, (event, raw: unknown) =>
    service.saveLocalExport(
      productionLocalExportRefSchema.parse(raw),
      async fileName => (await deps.pickExportPath?.(event.sender, fileName)) ?? null
    )
  );
  ipc.handle(IPC_CHANNELS.productionsUpdateBrief, (_event, raw: unknown) =>
    service.updateBrief(productionBriefUpdateSchema.parse(raw))
  );
  ipc.handle(IPC_CHANNELS.productionsUpdateBrandKit, (_event, raw: unknown) =>
    service.updateBrandKit(productionBrandKitUpdateSchema.parse(raw))
  );
  ipc.handle(IPC_CHANNELS.productionsLibraryImages, (_event, raw: unknown) =>
    service.libraryImages(productionLibraryImagesRequestSchema.parse(raw))
  );
  ipc.handle(IPC_CHANNELS.productionsImage, (_event, raw: unknown) =>
    service.image(productionFileRefSchema.parse(raw))
  );
  ipc.handle(
    IPC_CHANNELS.productionsUploadImage,
    async (): Promise<ProductionsResult<ProductionUploadedImage | null>> => {
      const scope = sessions.scopeKey();
      const api = auth.getSessionBoundApiClient();
      if (!scope || !api) return { ok: false, error: { kind: 'signed-out', message: 'Sign in to upload an image.' } };
      try {
        const value = await pickAndUploadImage({
          api,
          title: 'Upload product photo to Files',
          stillCurrent: () => scope === sessions.scopeKey(),
        });
        return { ok: true, value };
      } catch (error) {
        return {
          ok: false,
          error: { kind: 'failed', message: error instanceof Error ? error.message : String(error) },
        };
      }
    }
  );
  ipc.handle(
    IPC_CHANNELS.productionsAddContext,
    async (_event, raw: unknown): Promise<ProductionsResult<ProductionContextAdded | null>> => {
      const parsed = productionContextRequestSchema.safeParse(raw);
      if (!parsed.success) {
        return { ok: false, error: { kind: 'failed', message: parsed.error.issues[0]?.message ?? 'Invalid request.' } };
      }
      const request = parsed.data;
      const scope = sessions.scopeKey();
      const api = auth.getSessionBoundApiClient();
      if (!scope || !api) return { ok: false, error: { kind: 'signed-out', message: 'Sign in to add context.' } };
      try {
        const paths = request.paths ?? (await pickContextPaths('Add product context'));
        if (!paths) return { ok: true, value: null };
        const value = await addContextPaths({
          api,
          productionId: request.id,
          paths,
          stillCurrent: () => scope === sessions.scopeKey(),
        });
        return { ok: true, value };
      } catch (error) {
        return {
          ok: false,
          error: { kind: 'failed', message: error instanceof Error ? error.message : String(error) },
        };
      }
    }
  );
  ipc.handle(IPC_CHANNELS.productionsClearLinkedFolder, (_event, raw: unknown): ProductionsResult<null> => {
    setLinkedFolder(productionRefSchema.parse(raw).id, null);
    return { ok: true, value: null };
  });
  ipc.handle(IPC_CHANNELS.productionsLinkedFolder, (_event, raw: unknown): ProductionsResult<string | null> => ({
    ok: true,
    value: getLinkedFolder(productionRefSchema.parse(raw).id),
  }));
  ipc.handle(
    IPC_CHANNELS.productionsProjectScan,
    async (_event, raw: unknown): Promise<ProductionsResult<ProductionProjectScan | null>> => {
      const { id } = productionRefSchema.parse(raw);
      try {
        return { ok: true, value: await projectScanFor(id) };
      } catch (error) {
        return failed(error);
      }
    }
  );
  ipc.handle(IPC_CHANNELS.productionsProjectScreens, (_event, raw: unknown): ProductionsResult<string[]> => ({
    ok: true,
    value: getProjectRefs(productionRefSchema.parse(raw).id).screens,
  }));
  ipc.handle(
    IPC_CHANNELS.productionsImportProject,
    async (_event, raw: unknown): Promise<ProductionsResult<ProductionProjectImported>> => {
      const parsed = productionProjectImportSchema.safeParse(raw);
      if (!parsed.success) {
        return { ok: false, error: { kind: 'failed', message: parsed.error.issues[0]?.message ?? 'Invalid request.' } };
      }
      const scope = sessions.scopeKey();
      const api = auth.getSessionBoundApiClient();
      if (!scope || !api) return { ok: false, error: { kind: 'signed-out', message: 'Sign in to use the project.' } };
      try {
        const { composition, refs, skipped } = await importProject(parsed.data, {
          api,
          productions: new ProductionsClient(api),
          capture: captureProjectPage,
          stillCurrent: () => scope === sessions.scopeKey(),
        });
        service.forgetPoster(parsed.data.id);
        return {
          ok: true,
          value: {
            screenFileIds: refs.screens,
            logoFileId: refs.logo,
            skipped,
            detail: await service.describe(composition, scope),
          },
        };
      } catch (error) {
        return failed(error);
      }
    }
  );
  registerProductionEditing(ipc, service);
  return service;
}
