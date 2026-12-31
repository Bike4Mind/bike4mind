import { ModelBackend, type ModelRecord } from '@bike4mind/common';
import type {
  DiscoveredModel,
  DiscoveryCredentials,
  DiscoveryFetchContext,
  DiscoverySource,
  SourceResult,
} from '../types';
import { compact, fetchJson, text } from './http';

export const SUBQ_MODELS_URL = 'https://api.subq.ai/v1/models';

/**
 * SubQ's `GET /v1/models` lists every model the key can use, chat AND decision, in the thin
 * OpenAI shape plus a display `name`: `{ id, name, object, created: 0, owned_by: 'subquadratic' }`.
 * No context window and no capability flags, so this is a MAINTAIN-only source like `./deepseek`:
 * it refreshes presence for a model the seed already introduced and can never introduce one alone.
 *
 * Only the Savant chat models are emitted. The Snap decision models live in the Decisions API
 * catalog, not the chat model registry, and the floating `-latest` aliases are not separate models.
 *
 * Emits NO `name`, the same omission `./kimi` and `./deepseek` make: the endpoint's names are
 * inconsistent (`subq-savant-1.5` is named after its id), and overwriting the seeded label with
 * one would churn a row on every run.
 */
interface SubqModel {
  id?: unknown;
  object?: unknown;
}

interface SubqModelList {
  data?: unknown;
}

/** A pinned Savant version: `subq-savant-<major>.<minor>`, never the `-latest` alias. */
const SAVANT_VERSION = /^subq-savant-\d+(\.\d+)*$/;

export function normalizeSubqModels(payload: unknown): DiscoveredModel[] {
  const list = payload as SubqModelList | null;
  const data = Array.isArray(list?.data) ? (list.data as SubqModel[]) : [];
  const records: DiscoveredModel[] = [];

  for (const entry of data) {
    const id = text(entry?.id);
    if (!id || (entry?.object !== undefined && entry.object !== 'model')) continue;
    if (!SAVANT_VERSION.test(id)) continue;
    records.push({
      modelId: id,
      patch: compact<Partial<ModelRecord>>({
        id,
        vendor: 'subquadratic',
        backend: ModelBackend.SubQ,
        type: 'text' as ModelRecord['type'],
        canStream: true,
      }),
    });
  }

  return records.sort((a, b) => a.modelId.localeCompare(b.modelId));
}

export function createSubqSource(): DiscoverySource {
  return {
    name: 'subq',
    kind: 'provider',
    isConfigured: (creds: DiscoveryCredentials) => Boolean(creds.subq),
    async fetch(ctx: DiscoveryFetchContext): Promise<SourceResult> {
      const response = await fetchJson<SubqModelList>(
        { url: SUBQ_MODELS_URL, headers: { authorization: `Bearer ${ctx.credentials.subq ?? ''}` } },
        ctx
      );
      if (!response.ok) return { ok: false, error: response.error, httpStatus: response.status };
      if (response.notModified) return { ok: false, error: 'unexpected 304 from a provider list' };

      const records = normalizeSubqModels(response.body);
      // A 200 with no Savant model is a broken parse or a key without chat access, never "SubQ retired
      // every model"; failing keeps absence bookkeeping frozen instead of deprecating the backend.
      if (records.length === 0)
        return { ok: false, error: 'model list held no chat model', httpStatus: response.status };

      // The endpoint lists only what THIS key may use (an Explorer org sees a subset), so a 200 is
      // not an exhaustive statement about the backend: no authoritativeFor, so absence never
      // deprecates a model another plan can still call.
      return { ok: true, records, httpStatus: response.status };
    },
  };
}
