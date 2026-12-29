import { z } from 'zod';
import {
  Permission,
  ProjectEvents,
  projectResponseSchema,
  HTTPError,
  ProjectNameSchema,
  InternalServerError,
  UnprocessableEntityError,
} from '@bike4mind/common';
import { fabFileRepository } from '@bike4mind/database/models/content/FabFileModel';
import { Project, projectRepository } from '@bike4mind/database/models/content/ProjectModel';
import { sessionRepository } from '@bike4mind/database/models/auth/SessionModel';
import * as projectService from '@bike4mind/services/projectService';
import { recordRequestFeatureUsed } from '@bike4mind/server-utils/analytics/featureUsed';
import { baseApi } from '@server/middlewares/baseApi';
import {
  assertProjectsReadScope,
  assertProjectsWriteScope,
  PROJECTS_READ_OR_WRITE_SCOPES,
} from '@server/projects/projectScopes';
import qs from 'qs';
import { accessibleBy } from '@casl/mongoose';
import { logEvent } from '@bike4mind/server-utils/utils/analyticsLog';
import { respond } from '@server/utils/respond';
import { withReadableProjectItems } from '@server/projects/projectItemReach';
import { resolveActiveOrg } from '@bike4mind/server-utils/utils/resolveActiveOrg';

const createProjectBodySchema = z.object({
  name: ProjectNameSchema,
  description: z.string().optional(),
  organizationId: z.string().optional(),
  sessionIds: z.array(z.string()).optional(),
  fileIds: z.array(z.string()).optional(),
});

// baseApi's scope gate is per route, so it admits either projects scope and each method asserts its own.
const handler = baseApi({ requiredScopes: PROJECTS_READ_OR_WRITE_SCOPES })
  .get(async (req, res) => {
    assertProjectsReadScope(req);
    const scope = !!req.ability ? accessibleBy(req.ability, Permission.read).ofType(Project) : { userId: req.user.id };
    const params = {
      ...qs.parse(req.query as Record<string, any>),
      filters: {
        scope,
      },
    };
    const projects = await projectService.searchProjects(req.user.id, params, {
      db: {
        projects: projectRepository,
      },
    });

    // An org key reaches org-shared projects through req.ability; their item ids are cut to its own reach.
    return res.json({ ...projects, data: await withReadableProjectItems(req.user, projects.data) });
  })
  .post(async (req, res) => {
    assertProjectsWriteScope(req);
    const body = createProjectBodySchema.parse(req.body);
    body.organizationId = await resolveActiveOrg(req, body.organizationId);
    try {
      const project = await projectService.createProject(req.user, body, {
        db: {
          projects: projectRepository,
          fabFiles: fabFileRepository,
          sessions: sessionRepository,
        },
      });

      await logEvent(
        {
          userId: req.user.id,
          type: ProjectEvents.CREATE_PROJECT,
          metadata: {
            projectId: project.id,
            projectName: project.name,
          },
        },
        { ability: req.ability }
      );

      if (body.sessionIds?.length) {
        await Promise.all(
          body.sessionIds.map((sessionId: string) =>
            logEvent(
              {
                userId: req.user.id,
                type: ProjectEvents.ADD_SESSION,
                metadata: {
                  projectId: project.id,
                  projectName: project.name,
                  contentId: sessionId,
                  contentType: 'session',
                },
              },
              { ability: req.ability }
            )
          )
        );
      }

      if (body.fileIds?.length) {
        await Promise.all(
          body.fileIds.map((fileId: string) =>
            logEvent(
              {
                userId: req.user.id,
                type: ProjectEvents.ADD_FILE,
                metadata: {
                  projectId: project.id,
                  projectName: project.name,
                  contentId: fileId,
                  contentType: 'file',
                },
              },
              { ability: req.ability }
            )
          )
        );
      }

      await recordRequestFeatureUsed(req, 'project_created');
      return respond(res, projectResponseSchema, project);
    } catch (error) {
      // A typed error from the service already carries the right status - createProject raises
      // BadRequestError when a supplied file or session does not resolve through the caller's
      // access predicate, which is reachable whenever a pick is revoked between select and submit.
      // Wrapping it in InternalServerError turned that 400 into a 500.
      if (error instanceof HTTPError) {
        throw error;
      }
      if ((error as { code?: number })?.code === 11000) {
        throw new UnprocessableEntityError(`Project ${req.body.name} already exists`);
      }
      throw new InternalServerError((error as Error).message);
    }
  });

export default handler;
