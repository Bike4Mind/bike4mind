import { ADMIN_ASSISTANT_SURFACE, type ISessionDocument } from '@bike4mind/common';

/**
 * Whether the chat panel must not offer a model switch for this session. The admin assistant runs
 * on the model set in the admin AI settings, which the server enforces (ChatCompletionProcess), so
 * every model-switch entry point in the panel checks this rather than its own surface test.
 */
export const isModelLocked = (session: Pick<ISessionDocument, 'surface'> | null | undefined): boolean =>
  session?.surface === ADMIN_ASSISTANT_SURFACE;

/**
 * Whether the panel must not gate sending on the user's own credits for this session. Only the admin
 * assistant can be platform-paid; the server decides that per turn (chatPayer.ts) and, when the
 * platform does not pay, refuses an unfunded turn with its own message.
 */
export const isOwnCreditGateWaived = (session: Pick<ISessionDocument, 'surface'> | null | undefined): boolean =>
  session?.surface === ADMIN_ASSISTANT_SURFACE;
