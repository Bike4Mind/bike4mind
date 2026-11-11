import { mutateOAuthCallbackMembership, withTransaction, type OAuthCallbackMutation } from '@bike4mind/database';

export async function mutatePreviewOAuthCallback(
  input: { clientId: string; callbackUri: string; operation: 'put' | 'delete' },
  recordAudit: (result: OAuthCallbackMutation) => Promise<{ id: string }>
): Promise<OAuthCallbackMutation & { auditId: string }> {
  return withTransaction(async session => {
    const result = await mutateOAuthCallbackMembership(input.clientId, input.callbackUri, input.operation, session);
    const audit = await recordAudit(result);
    if (!audit || typeof audit.id !== 'string' || !audit.id) throw new Error('Strict callback audit required');
    return { ...result, auditId: audit.id };
  });
}
