import { redactSessionForClient, type ISessionDocument, type SessionResponse } from '@bike4mind/common';

/**
 * Explicit allowlist onto the public SessionResponse shape. Redaction already strips the
 * server-owned fields; the allowlist additionally keeps every undocumented internal field off
 * the wire, so a new ISession field is private until someone adds it here and to the schema.
 */
export function toPublicSession(session: ISessionDocument): SessionResponse {
  const redacted = redactSessionForClient(session);
  return {
    id: redacted.id,
    _id: redacted.id,
    name: redacted.name,
    userId: redacted.userId,
    organizationId: redacted.organizationId,
    knowledgeIds: redacted.knowledgeIds,
    artifactIds: redacted.artifactIds,
    tags: redacted.tags?.map(({ name, strength }) => ({ name, strength })),
    forceKnowledgeRetrieval: redacted.forceKnowledgeRetrieval,
    retrievalTags: redacted.retrievalTags,
    lakeScopeExplicit: redacted.lakeScopeExplicit,
    includeLibraryFiles: redacted.includeLibraryFiles,
    promptCacheTtl: redacted.promptCacheTtl,
    lastUsedModel: redacted.lastUsedModel,
    retentionMode: redacted.retentionMode,
    firstCreated: redacted.firstCreated,
    lastUpdated: redacted.lastUpdated,
    updatedAt: session.updatedAt,
    // Read off the document: a tombstone only reaches here from the change listing.
    ...(session.deletedAt ? { deletedAt: session.deletedAt } : {}),
  };
}
