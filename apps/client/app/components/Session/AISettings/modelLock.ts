import { ADMIN_ASSISTANT_SURFACE, type ISessionDocument } from '@bike4mind/common';

/**
 * Whether the chat panel must not offer a model switch for this session. The admin assistant runs
 * on the model set in the admin AI settings, which the server enforces (ChatCompletionProcess), so
 * every model-switch entry point in the panel checks this rather than its own surface test.
 */
export const isModelLocked = (session: Pick<ISessionDocument, 'surface'> | null | undefined): boolean =>
  session?.surface === ADMIN_ASSISTANT_SURFACE;
