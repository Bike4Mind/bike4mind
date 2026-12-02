import type { ChatModelOption } from '@shared/chat';

/**
 * Why a model on this device cannot answer in a chat synced with the web: the turn runs on the
 * server (see sendLinkedTurn), which cannot reach it. Shown on the picker row in place of its provider.
 */
export const LOCAL_MODEL_IN_WEB_CHAT = 'Runs on this device. Synced chats reply from Bike4Mind.';

/** One page of `GET /api/v1/models`: its raw rows, or null when the answer is not that shape. */
export function readPublicModelPage(wire: unknown): { rows: unknown[]; nextCursor: string | null } | null {
  if (!wire || typeof wire !== 'object') return null;
  const { data, next_cursor: nextCursor } = wire as { data?: unknown; next_cursor?: unknown };
  if (!Array.isArray(data)) return null;
  return { rows: data, nextCursor: typeof nextCursor === 'string' && nextCursor ? nextCursor : null };
}

/**
 * The models a synced web chat can send a turn on: the text rows of `/api/v1/models`, which lists
 * exactly what `POST /api/v1/turns` accepts for this caller (the server already dropped disabled
 * and keyless ones). Unlike the local chat list, a model without tool support stays: the server runs
 * the turn, not Desktop's agent loop.
 *
 * Read field by field rather than through PublicModelSchema, so a row with a backend this build does
 * not know yet is still offered instead of failing the whole list.
 */
export function selectWebChatModels(rows: readonly unknown[]): ChatModelOption[] {
  const seen = new Set<string>();
  return rows.flatMap((raw): ChatModelOption[] => {
    if (!raw || typeof raw !== 'object') return [];
    const row = raw as Record<string, unknown>;
    if (row.type !== 'text' || typeof row.id !== 'string' || !row.id || seen.has(row.id)) return [];
    seen.add(row.id);
    const contextWindow = positive(row.context_window);
    const maxOutputTokens = positive(row.max_output_tokens);
    return [
      {
        id: row.id,
        name: typeof row.name === 'string' && row.name ? row.name : row.id,
        ...(typeof row.backend === 'string' ? { backend: row.backend } : {}),
        ...(contextWindow ? { contextWindow } : {}),
        ...(maxOutputTokens ? { maxOutputTokens } : {}),
        ...(typeof row.supports_vision === 'boolean' ? { supportsVision: row.supports_vision } : {}),
        ...(typeof row.supports_tools === 'boolean' ? { supportsTools: row.supports_tools } : {}),
        // A linked turn sends no effort (see SessionTurnRequest), so none is offered.
        supportsReasoningEffort: false,
      },
    ];
  });
}

/** Device models, kept visible but not pickable in a synced chat, so their absence is explained. */
export function localModelsForWebChat(local: readonly ChatModelOption[]): ChatModelOption[] {
  return local.map(model => ({ ...model, unavailable: LOCAL_MODEL_IN_WEB_CHAT }));
}

function positive(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * What the composer says when the server refused a synced-chat send and its model is not in the
 * server's current list; null when the model is listed, so the server's own reason stands.
 */
export function webChatModelRefusal(modelId: string, offered: readonly ChatModelOption[]): string | null {
  if (offered.some(model => model.id === modelId && !model.unavailable)) return null;
  const label = modelId || 'No model';
  return `${label} is not available in this synced chat. Pick another model and send again.`;
}
