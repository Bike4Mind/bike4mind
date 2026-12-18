import { IArtifactRepository } from '@bike4mind/common';
import { secureParameters, ForbiddenError, NotFoundError, UnauthorizedError } from '@bike4mind/utils';
import { z } from 'zod';
import {
  retireArtifactInstalls,
  type RetireArtifactInstallsAdapters,
} from '../installedAppService/retireArtifactInstalls';

const deleteArtifactSchema = z.object({
  id: z.string(),
  hardDelete: z.boolean().prefault(false), // For future implementation
});

type DeleteArtifactParameters = z.infer<typeof deleteArtifactSchema>;

interface DeleteArtifactAdapters {
  db: {
    artifacts: Pick<IArtifactRepository, 'findOne' | 'update'>;
  };
  /** Retires other users' installs of the artifact, which hold copies of its content. */
  installedApps: RetireArtifactInstallsAdapters;
  /**
   * Given only when the caller asked to take the artifact's live pages down too. Runs after the
   * permission check and before the soft delete, so a failure leaves the artifact in place to retry.
   */
  livePages?: { unpublish: (artifactId: string) => Promise<unknown> };
}

/**
 * Soft deletes an artifact (marks as deleted but keeps in database), then retires every install of
 * it (retireArtifactInstalls). If retiring fails, the delete is still committed and the error is
 * thrown; repeating the delete retries it before answering 404. With `livePages` (owner only), the
 * owner's live pages of the artifact are taken down first.
 */
export const deleteArtifact = async (
  userId: string,
  parameters: DeleteArtifactParameters,
  adapters: DeleteArtifactAdapters
) => {
  const { db } = adapters;
  const { id } = secureParameters(parameters, deleteArtifactSchema);

  // Find the artifact by custom id field (supports legacy string IDs)
  const artifact = await db.artifacts.findOne({ id });
  if (!artifact) {
    throw new NotFoundError('Artifact not found');
  }

  if (artifact.deletedAt) {
    if (canUserDeleteArtifact(userId, artifact)) await retireArtifactInstalls([artifact.id], adapters.installedApps);
    throw new NotFoundError('Artifact not found');
  }

  // Check delete permissions
  if (!canUserDeleteArtifact(userId, artifact)) {
    throw new UnauthorizedError('Delete access denied');
  }

  if (adapters.livePages) {
    // The takedown matches pages the caller owns, so for a non-owner it would quietly do nothing.
    if (artifact.userId !== userId) throw new ForbiddenError("Only the artifact's owner can take its live pages down");
    await adapters.livePages.unpublish(artifact.id);
  }

  // Perform soft delete
  const updateData: Parameters<IArtifactRepository['update']>[0] = {
    id: artifact.id,
    deletedAt: new Date(),
    status: 'deleted',
    updatedAt: new Date(),
  };

  await db.artifacts.update(updateData);
  await retireArtifactInstalls([artifact.id], adapters.installedApps);

  return {
    success: true,
    message: 'Artifact deleted successfully',
  };
};

/**
 * Check if user can delete artifact
 */
function canUserDeleteArtifact(userId: string, artifact: any): boolean {
  // Owner always has delete access
  if (artifact.userId === userId) {
    return true;
  }

  // Check explicit delete permissions
  if (artifact.permissions?.canDelete?.includes(userId)) {
    return true;
  }

  return false;
}
