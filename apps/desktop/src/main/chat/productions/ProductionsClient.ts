import { z } from 'zod';
import { isAxiosError } from 'axios';
import type { AuthenticatedApiClient } from '@bike4mind/client-auth';
import {
  SearchFilesResponseSchema,
  StudioCompositionResponseSchema,
  StudioCompositionSummaryResponseSchema,
  StudioRenderCreateResponseSchema,
  StudioRenderJobListSchema,
  type FileResponse,
  type StudioBrandKit,
  type StudioCompositionBrief,
  type StudioCompositionResponse,
  type StudioCompositionSummaryResponse,
  type StudioCompositionTemplate,
  type StudioRenderJob,
  type StudioTimeline,
} from '@bike4mind/common';
import {
  ProductionActionResponseSchema,
  SpeechWordTimingSchema,
  type ProductionAction,
  type ProductionActionRequest,
  type ProductionActionResponse,
  type StudioCompositionCreateBody,
  type StudioCompositionUpdateInput,
  type StudioShot,
} from '@bike4mind/common';
import type { ProductionSpeechScript } from '@shared/productions';
import type { BillingPayer } from '@shared/account';
import type { ProductionsErrorKind } from '@shared/productions';
import { currentBillingPayer } from '../../account/billingPayer';

const ItemResponseSchema = z.object({ composition: StudioCompositionResponseSchema });
const ItemReadResponseSchema = ItemResponseSchema.extend({
  supportsLocalMedia: z.literal(true).optional().catch(undefined),
});

export type ProductionRead = StudioCompositionResponse & { supportsLocalMedia?: true };
const ListResponseSchema = z.object({ data: z.array(StudioCompositionSummaryResponseSchema) });

/** ms. A render submit prices and holds credits per output before answering. */
const TIMEOUT_MS = { read: 30_000, write: 60_000, action: 90_000 } as const;

const BASE = '/api/studio/compositions';
const itemPath = (id: string) => `${BASE}/${encodeURIComponent(id)}`;

export class ProductionsError extends Error {
  constructor(
    readonly kind: ProductionsErrorKind,
    message: string
  ) {
    super(message);
  }
}

export function requireLocalMediaSupport(composition: ProductionRead): void {
  if (!composition.supportsLocalMedia) {
    throw new ProductionsError(
      'failed',
      'This server cannot save local production media yet. Try again after the server is updated, or choose Bike4Mind credits for this step.'
    );
  }
}

const ErrorBodySchema = z.object({
  code: z.string().max(100).optional().catch(undefined),
  error: z.string().max(200).optional().catch(undefined),
  message: z.string().max(1000).optional().catch(undefined),
});

export const NOT_ENABLED_MESSAGE = 'Productions is not enabled for your account yet.';

/**
 * Map a failed call to what the tab acts on. The rollout gate answers 403 `FEATURE_DISABLED` on
 * every route; a 404 on the list route (which has no id to miss) means a server without the routes.
 */
export function toProductionsError(error: unknown, action: string, route: 'list' | 'item'): ProductionsError {
  if (error instanceof ProductionsError) return error;
  if (!isAxiosError(error)) {
    if (error instanceof z.ZodError)
      return new ProductionsError('failed', `${action} failed: the server sent an unexpected reply.`);
    return new ProductionsError(
      'failed',
      `${action} failed: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  const status = error.response?.status;
  const parsed = ErrorBodySchema.safeParse(error.response?.data);
  const body = parsed.success ? parsed.data : {};
  if (status === 403 && body.code === 'FEATURE_DISABLED')
    return new ProductionsError('not-enabled', NOT_ENABLED_MESSAGE);
  if (status === 404 && route === 'list') return new ProductionsError('not-enabled', NOT_ENABLED_MESSAGE);
  if (status === 404) return new ProductionsError('not-found', 'This production does not exist or is not yours.');
  if (status === 401)
    return new ProductionsError('signed-out', 'Your session ended. Sign in again to see Productions.');
  const detail = body.message ?? body.error;
  if (detail) return new ProductionsError('failed', `${action} failed: ${detail}`);
  if (status) return new ProductionsError('failed', `${action} failed with HTTP ${status}.`);
  return new ProductionsError('failed', `${action} failed: ${error.message}`);
}

/** The compositions and renders routes, each response checked against the shared schema. */
export class ProductionsClient {
  /** `getPayer` is read per render, so a payer switch applies to the very next export. */
  constructor(
    private readonly api: AuthenticatedApiClient,
    private readonly getPayer: () => BillingPayer | Promise<BillingPayer> = currentBillingPayer
  ) {}

  async list(query: { limit: number; skip: number }): Promise<StudioCompositionSummaryResponse[]> {
    try {
      const response = await this.api.get<unknown>(BASE, { params: query, timeout: TIMEOUT_MS.read });
      return ListResponseSchema.parse(response).data;
    } catch (error) {
      throw toProductionsError(error, 'Listing your productions', 'list');
    }
  }

  async get(id: string): Promise<ProductionRead> {
    try {
      const { composition, supportsLocalMedia } = ItemReadResponseSchema.parse(
        await this.api.get<unknown>(itemPath(id), { timeout: TIMEOUT_MS.read })
      );
      return supportsLocalMedia ? { ...composition, supportsLocalMedia } : composition;
    } catch (error) {
      throw toProductionsError(error, 'Opening the production', 'item');
    }
  }

  async create(body: {
    title: string;
    template: StudioCompositionTemplate;
    brief?: StudioCompositionBrief;
    timeline?: StudioTimeline;
  }): Promise<StudioCompositionResponse> {
    try {
      return ItemResponseSchema.parse(await this.api.post<unknown>(BASE, body, { timeout: TIMEOUT_MS.write }))
        .composition;
    } catch (error) {
      throw toProductionsError(error, 'Creating the production', 'list');
    }
  }

  /** 204 with no body; the Library files the production used are kept. */
  async remove(id: string): Promise<void> {
    try {
      await this.api.delete<unknown>(itemPath(id), { timeout: TIMEOUT_MS.write });
    } catch (error) {
      throw toProductionsError(error, 'Deleting the production', 'item');
    }
  }

  /** PATCH replaces each given field whole. AuthenticatedApiClient has no patch(); its axios instance carries the same auth. */
  async update(
    id: string,
    patch:
      | { title: string }
      | { timeline: StudioTimeline }
      | { shots: StudioShot[] }
      | { brief: StudioCompositionBrief }
      | { brandKit: StudioBrandKit },
    action: string
  ): Promise<StudioCompositionResponse> {
    try {
      const response = await this.api
        .getAxiosInstance()
        .patch<unknown>(itemPath(id), patch, { timeout: TIMEOUT_MS.write });
      return ItemResponseSchema.parse(response.data).composition;
    } catch (error) {
      throw toProductionsError(error, action, 'item');
    }
  }

  async renders(id: string): Promise<StudioRenderJob[]> {
    try {
      const response = await this.api.get<unknown>(`${itemPath(id)}/renders`, { timeout: TIMEOUT_MS.read });
      return StudioRenderJobListSchema.parse(response).data;
    } catch (error) {
      throw toProductionsError(error, 'Checking the exports', 'item');
    }
  }

  async render(id: string, outputIds: string[], skipLocalMedia?: boolean): Promise<StudioRenderJob[]> {
    try {
      // Null is stated, never omitted: an omitted payer bills the active organization, not the Personal pick.
      const { organization_id } = await this.getPayer();
      const response = await this.api.post<unknown>(
        `${itemPath(id)}/renders`,
        { outputIds, organization_id, ...(skipLocalMedia ? { skipLocalMedia: true } : {}) },
        { timeout: TIMEOUT_MS.write }
      );
      return StudioRenderCreateResponseSchema.parse(response).jobs;
    } catch (error) {
      throw toProductionsError(error, 'Starting the export', 'item');
    }
  }

  /** PATCH of any content fields, each replaced whole; used by the director tools. */
  async updateContent(
    id: string,
    patch: Partial<StudioCompositionUpdateInput>,
    action: string
  ): Promise<StudioCompositionResponse> {
    try {
      const response = await this.api
        .getAxiosInstance()
        .patch<unknown>(itemPath(id), patch, { timeout: TIMEOUT_MS.write });
      return ItemResponseSchema.parse(response.data).composition;
    } catch (error) {
      throw toProductionsError(error, action, 'item');
    }
  }

  /** One server-run generation action; `pending` means call again with the same runId. */
  async runAction(id: string, request: ProductionActionRequest): Promise<ProductionActionResponse> {
    try {
      const response = await this.api.post<unknown>(`${itemPath(id)}/actions`, request, {
        timeout: ACTION_TIMEOUT_MS,
      });
      return ProductionActionResponseSchema.parse(response);
    } catch (error) {
      throw toProductionsError(error, 'Running the production step', 'item');
    }
  }

  /** The caller's readable Library images; the search route is not paginated, so this is the best `limit`. */
  async searchImages(query: string | undefined, limit: number): Promise<FileResponse[]> {
    try {
      const response = await this.api.get<unknown>('/api/v1/files/search', {
        params: { type: 'image', limit, ...(query ? { q: query } : {}) },
        timeout: TIMEOUT_MS.read,
      });
      return SearchFilesResponseSchema.parse(response).files;
    } catch (error) {
      // The item mapping would word a 404 as a missing production; here it means a server without this route.
      if (isAxiosError(error) && error.response?.status === 404)
        throw new ProductionsError('failed', 'Listing your Library images failed: this server does not offer it.');
      throw toProductionsError(error, 'Listing your Library images', 'item');
    }
  }

  /* --- Shots board and timeline editing --- */

  /** A hook variation: a whole production body, as web Studio sends it. */
  async createFromBody(body: StudioCompositionCreateBody): Promise<StudioCompositionResponse> {
    try {
      return ItemResponseSchema.parse(await this.api.post<unknown>(BASE, body, { timeout: TIMEOUT_MS.write }))
        .composition;
    } catch (error) {
      throw toProductionsError(error, 'Creating the variation', 'list');
    }
  }

  /** The server waits on the jobs for a while before answering `pending`; the caller calls again with the same runId. */
  async action(id: string, body: { action: ProductionAction; runId: string }): Promise<ProductionActionResponse> {
    try {
      const response = await this.api.post<unknown>(`${itemPath(id)}/actions`, body, {
        timeout: TIMEOUT_MS.action,
      });
      return ProductionActionResponseSchema.parse(response);
    } catch (error) {
      throw toProductionsError(error, 'Running the action', 'item');
    }
  }

  async speechScript(fileId: string): Promise<ProductionSpeechScript | null> {
    try {
      const response = await this.api.get<unknown>(`/api/studio/files/${encodeURIComponent(fileId)}/speech-script`, {
        timeout: TIMEOUT_MS.read,
      });
      return SpeechScriptResponseSchema.parse(response).script;
    } catch (error) {
      throw toProductionsError(error, 'Reading the voice script', 'item');
    }
  }
}

/** ms. A ceiling well over the actions route's own wait (about 40 s, under its 60 s Lambda limit) before it answers pending. */
const ACTION_TIMEOUT_MS = 200_000;

const SpeechScriptResponseSchema = z.object({
  script: z
    .object({
      text: z.string(),
      truncated: z.boolean(),
      wordTimings: z.array(SpeechWordTimingSchema).optional(),
      durationMs: z.number().optional(),
    })
    .nullable(),
});
