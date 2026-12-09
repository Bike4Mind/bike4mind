import { z } from 'zod';
import { ProjectEvents, ProjectNameSchema, projectResponseSchema } from '@bike4mind/common';
import {
  fabFileRepository,
  projectRepository,
  sessionRepository,
  userRepository,
  withTransaction,
} from '@bike4mind/database';
import { projectService } from '@bike4mind/services';
import { BadRequestError, UnprocessableEntityError } from '@bike4mind/utils';
import { baseApi } from '@server/middlewares/baseApi';
import { cleanUpRevokedFileReferences, projectRevokeCleanupTargets } from '@server/sharing/revokedFileReferences';
import {
  assertProjectsReadScope,
  assertProjectsWriteScope,
  PROJECTS_READ_OR_WRITE_SCOPES,
} from '@server/projects/projectScopes';
import { isDuplicateKeyError } from '@bike4mind/server-utils/utils/isDuplicateKeyError';
import { logEvent } from '@bike4mind/server-utils/utils/analyticsLog';
import { respond } from '@server/utils/respond';
import { rescopeUserSubscriptions } from '@server/websocket/rescopeUserSubscriptions';

const updateProjectBodySchema = z.object({
  name: ProjectNameSchema.optional(),
  description: z.string().optional(),
});

// baseApi's scope gate is per route, so it admits either projects scope and each method asserts its own.
const handler = baseApi({ requiredScopes: PROJECTS_READ_OR_WRITE_SCOPES })
  .get(async (req, res) => {
    assertProjectsReadScope(req);
    const project = await projectService.get(req.user.id, req.query as any, {
      db: {
        projects: projectRepository,
        users: userRepository,
      },
    });
    return respond(res, projectResponseSchema, project);
  })
  .put(async (req, res) => {
    assertProjectsWriteScope(req);
    const { id } = req.query as { id?: string | string[] };
    if (typeof id !== 'string' || !id) {
      throw new BadRequestError('Invalid project id');
    }
    let project;
    const body = updateProjectBodySchema.parse(req.body);
    try {
      project = await projectService.update(
        req.user.id,
        // id comes after the body spread so the URL param wins over any body field.
        { ...body, id },
        {
          db: {
            projects: projectRepository,
          },
        }
      );
    } catch (error) {
      // Renaming to a name the user already has trips the userId_1_name_1 partial-unique
      // index (code 11000). Surface a 4xx instead of a 500 that leaks the raw index name,
      // matching the POST handler in ../index.ts.
      if (isDuplicateKeyError(error) && req.body?.name !== undefined) {
        throw new UnprocessableEntityError(`Project ${req.body.name} already exists`);
      }
      throw error;
    }

    await logEvent(
      {
        userId: req.user.id,
        type: ProjectEvents.UPDATE_PROJECT,
        metadata: {
          projectId: project.id,
          projectName: project.name,
          updatedFields: Object.keys(body),
        },
      },
      { ability: req.ability }
    );

    return res.json(project);
  })
  .delete(async (req, res) => {
    assertProjectsWriteScope(req);
    // Get project before deletion for event logging
    const project = await projectService.get(req.user.id, req.query as any, {
      db: {
        projects: projectRepository,
        users: userRepository,
      },
    });

    // Read before the delete: its cascade prunes the project's file list.
    const cleanUpTargets = await projectRevokeCleanupTargets(project.id, undefined, req.logger);

    const affectedUserIds = await withTransaction(async () => {
      const affected = new Set<string>();
      await projectService.deleteProject(
        req.user.id,
        { id: project.id },
        {
          db: {
            projects: projectRepository,
            sessions: sessionRepository,
            fabFiles: fabFileRepository,
            users: userRepository,
          },
          onAccessRemoved: ids => ids.forEach(id => affected.add(id)),
        }
      );
      return [...affected];
    });
    await rescopeUserSubscriptions(affectedUserIds, req.logger);

    await cleanUpRevokedFileReferences(cleanUpTargets, req.logger);

    await logEvent(
      {
        userId: req.user.id,
        type: ProjectEvents.DELETE_PROJECT,
        metadata: {
          projectId: project.id,
          projectName: project.name,
        },
      },
      { ability: req.ability }
    );

    return res.status(204).end();
  });

export default handler;
