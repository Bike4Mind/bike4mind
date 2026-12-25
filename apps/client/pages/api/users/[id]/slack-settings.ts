import { initializeSlackPackage } from '@bike4mind/server-utils/integrations/slack/slackPackageInit';
import { resolveNotificationDestination } from '@bike4mind/slack';
initializeSlackPackage();

import { baseApi } from '@server/middlewares/baseApi';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { User, Session, Agent, Project, readAccessArms } from '@bike4mind/database';
import { z } from 'zod';
import { Logger } from '@bike4mind/observability';
import { isValidObjectId } from '@bike4mind/server-utils/utils/objectId';

const KeywordRoutingRuleSchema = z.object({
  keywords: z
    .array(z.string().min(1).max(100))
    .min(1, 'At least one keyword is required')
    .max(20, 'Maximum 20 keywords per rule'),
  notebookId: z.string().min(1),
});

const SlackSettingsSchema = z.object({
  slackUserId: z.string().optional(),
  defaultNotebookId: z.string().optional(),
  autoCreateNotebook: z.boolean().optional(),
  notebookNamePrefix: z.string().optional(),
  defaultProjectId: z.string().optional(),
  agentNotebookRouting: z
    .object({
      dev: z.string().optional(),
      pm: z.string().optional(),
      analyst: z.string().optional(),
      researcher: z.string().optional(),
      agent: z.string().optional(),
    })
    .optional(),
  keywordRouting: z.array(KeywordRoutingRuleSchema).max(10, 'Maximum 10 routing rules').optional(),
  customAgentId: z.string().optional(),
  githubNotifications: z
    .object({
      enabled: z.boolean(),
      prOpened: z.boolean().optional(),
      prReviewRequested: z.boolean().optional(),
      prApproved: z.boolean().optional(),
      prChangesRequested: z.boolean().optional(),
      prMerged: z.boolean().optional(),
      ciFailed: z.boolean().optional(),
      ciPassed: z.boolean().optional(),
      mentions: z.boolean().optional(),
      channels: z
        .object({
          default: z.string().optional(),
          ciAlerts: z.string().optional(),
        })
        .optional(),
    })
    .optional(),
});

const handler = baseApi()
  .patch(
    asyncHandler<{}, unknown, unknown, { id?: string }>(async (req, res) => {
      const userId = req.query.id;
      const requestingUserId = req.user?.id;

      // Users can only update their own settings (or admins can update any)
      if (userId !== requestingUserId && !req.user?.isAdmin) {
        return res.status(403).json({ error: 'Not authorized to update these settings' });
      }

      try {
        const slackSettings = SlackSettingsSchema.parse(req.body);

        // An id the user did not change that no longer resolves (deleted, access lost) is dropped
        // and reported instead of blocking the save. New or changed ids are still refused.
        const storedUser = await User.findById(userId).select('slackSettings groups');
        const stored = storedUser?.slackSettings ?? {};
        const removed: Array<{ field: string; id: string }> = [];

        // Validate and sanitize keyword routing rules
        if (slackSettings.keywordRouting && slackSettings.keywordRouting.length > 0) {
          const notebookIds = slackSettings.keywordRouting.map(rule => rule.notebookId);
          const uniqueNotebookIds = Array.from(new Set(notebookIds));
          const queryableNotebookIds = uniqueNotebookIds.filter(id => isValidObjectId(id));

          // Verify all notebooks exist and belong to the user
          const notebooks =
            queryableNotebookIds.length > 0
              ? await Session.find({
                  _id: { $in: queryableNotebookIds },
                  userId: userId,
                  deletedAt: { $exists: false },
                }).select('_id')
              : [];

          const validNotebookIds = new Set(notebooks.map((n: { _id: { toString: () => string } }) => n._id.toString()));

          const storedKeywordIds = new Set((stored.keywordRouting ?? []).map(rule => rule.notebookId));
          const staleIds = new Set<string>();
          for (const notebookId of uniqueNotebookIds) {
            if (validNotebookIds.has(notebookId)) continue;
            if (!storedKeywordIds.has(notebookId)) {
              return res.status(400).json({
                error: `Notebook ${notebookId} not found or does not belong to you`,
              });
            }
            staleIds.add(notebookId);
            removed.push({ field: 'keywordRouting', id: notebookId });
          }
          slackSettings.keywordRouting = slackSettings.keywordRouting.filter(rule => !staleIds.has(rule.notebookId));

          // Sanitize keywords: lowercase and trim whitespace
          slackSettings.keywordRouting = slackSettings.keywordRouting.map(rule => ({
            ...rule,
            keywords: rule.keywords.map(kw => kw.toLowerCase().trim()).filter(kw => kw.length > 0),
          }));

          // Filter out rules with empty keywords after sanitization
          slackSettings.keywordRouting = slackSettings.keywordRouting.filter(rule => rule.keywords.length > 0);
          if (slackSettings.keywordRouting.length === 0) delete slackSettings.keywordRouting;
        }

        // Validate defaultNotebookId ownership (mirror keywordRouting above). This value is
        // later dereferenced by Slack handlers (/notebook status, quick-ask routing) with no
        // ownership re-check, so a new or changed foreign notebook id must be rejected at write time.
        if (slackSettings.defaultNotebookId) {
          const id = slackSettings.defaultNotebookId;
          const unchanged = id === stored.defaultNotebookId;
          if (!isValidObjectId(id) && !unchanged) {
            return res.status(400).json({ error: 'Invalid notebook ID format' });
          }
          const notebook =
            isValidObjectId(id) &&
            (await Session.findOne({ _id: id, userId, deletedAt: { $exists: false } }).select('_id'));

          if (!notebook) {
            if (!unchanged) {
              return res.status(400).json({ error: 'Default notebook not found or does not belong to you' });
            }
            removed.push({ field: 'defaultNotebookId', id });
            delete slackSettings.defaultNotebookId;
          }
        }

        // Same ownership rule for per-agent routing targets. Explicitly configured targets must be owned;
        // the runtime resolveAccessibleNotebookId is more lenient only because lastNotebookId is auto-set.
        const agentRouting: Record<string, string | undefined> = slackSettings.agentNotebookRouting ?? {};
        const storedAgentRouting: Record<string, string | undefined> = stored.agentNotebookRouting ?? {};
        for (const [key, notebookId] of Object.entries(agentRouting)) {
          if (!notebookId) continue;
          const unchanged = notebookId === storedAgentRouting[key];
          if (!isValidObjectId(notebookId) && !unchanged) {
            return res.status(400).json({ error: 'Invalid notebook ID format' });
          }
          const notebook =
            isValidObjectId(notebookId) &&
            (await Session.findOne({ _id: notebookId, userId, deletedAt: { $exists: false } }).select('_id'));

          if (!notebook) {
            if (!unchanged) {
              return res.status(400).json({ error: 'Agent routing notebook not found or does not belong to you' });
            }
            removed.push({ field: `agentNotebookRouting.${key}`, id: notebookId });
            delete agentRouting[key];
          }
        }

        // Validate defaultProjectId access (owner or member, mirroring the customAgentId check).
        if (slackSettings.defaultProjectId) {
          const id = slackSettings.defaultProjectId;
          const unchanged = id === stored.defaultProjectId;
          if (!isValidObjectId(id) && !unchanged) {
            return res.status(400).json({ error: 'Invalid project ID format' });
          }
          const project =
            isValidObjectId(id) &&
            (await Project.findOne({
              _id: id,
              $or: [{ userId }, { 'users.userId': userId }],
              deletedAt: { $exists: false },
            }).select('_id'));

          if (!project) {
            if (!unchanged) {
              return res.status(400).json({ error: 'Default project not found or not accessible' });
            }
            removed.push({ field: 'defaultProjectId', id });
            delete slackSettings.defaultProjectId;
          }
        }

        if (slackSettings.slackUserId) {
          // Only the OAuth callback may write a Slack identity, so a submitted id that differs
          // from the stored one is a manual claim and is refused.
          if (stored.slackUserId !== slackSettings.slackUserId) {
            return res.status(400).json({ error: 'Use Connect with Slack to verify your Slack identity' });
          }
        }

        // A disabled preference is not delivered anywhere, and re-verifying stale channels would
        // block the user from turning it off. Only channels that will actually be used are checked.
        const githubChannels =
          slackSettings.githubNotifications?.enabled === false
            ? []
            : Object.values(slackSettings.githubNotifications?.channels ?? {});

        for (const channelId of githubChannels) {
          if (channelId) {
            try {
              await resolveNotificationDestination(userId!, channelId);
            } catch (error) {
              Logger.warn('Slack notification destination verification failed', { userId, channelId, error });
              return res.status(400).json({ error: 'Choose a channel you belong to in your linked Slack workspace' });
            }
          }
        }

        // Validate custom agent exists and is accessible to user
        if (slackSettings.customAgentId) {
          const id = slackSettings.customAgentId;
          const unchanged = id === stored.customAgentId;
          if (!isValidObjectId(id) && !unchanged) {
            return res.status(400).json({ error: 'Invalid agent ID format' });
          }

          const agent =
            isValidObjectId(id) &&
            (await Agent.findOne({
              _id: id,
              // An admin may save for another user, so the arms use that user's groups.
              $or: readAccessArms(
                userId === requestingUserId ? req.user! : { id: userId!, groups: storedUser?.groups ?? [] }
              ),
              deletedAt: { $exists: false },
            }));

          if (!agent) {
            if (!unchanged) {
              return res.status(400).json({ error: 'Selected custom agent not found or not accessible' });
            }
            removed.push({ field: 'customAgentId', id });
            delete slackSettings.customAgentId;
          }
        }

        // Preference keys a PATCH may clear. A key missing from the body is removed, so clearing a
        // field in the profile UI clears it here too. The OAuth identity fields are excluded: they
        // are written by the callback and removed only by an explicit unlink below.
        // githubNotifications is excluded too: its own settings section always sends the whole
        // object, so only an unlink clears it and a Slack settings save cannot wipe it.
        const $set: Record<string, unknown> = {};
        const $unset: Record<string, 1> = {};
        const providedKeys = new Set<string>();
        for (const [key, value] of Object.entries(slackSettings)) {
          if (value === undefined) continue;
          providedKeys.add(key);
          if (key !== 'slackUserId') $set[`slackSettings.${key}`] = value;
        }
        for (const key of [
          'defaultNotebookId',
          'autoCreateNotebook',
          'notebookNamePrefix',
          'defaultProjectId',
          'agentNotebookRouting',
          'keywordRouting',
          'customAgentId',
        ]) {
          if (!providedKeys.has(key)) $unset[`slackSettings.${key}`] = 1;
        }
        if (slackSettings.slackUserId === '') {
          $unset['slackSettings.githubNotifications'] = 1;
          $unset['slackSettings.slackUserId'] = 1;
          $unset['slackSettings.slackTeamId'] = 1;
          $unset['slackSettings.slackUserToken'] = 1;
          $unset['slackSettings.slackUserScopes'] = 1;
          $unset['slackSettings.slackTeamDomain'] = 1;
          $unset['slackSettings.slackDisplayName'] = 1;
          $unset['slackSettings.slackLinkedAt'] = 1;
        }
        for (const path of Object.keys($unset)) delete $set[path];

        const updatedUser = await User.findByIdAndUpdate(
          userId,
          { $set, $unset },
          { returnDocument: 'after', runValidators: true }
        );

        if (!updatedUser) {
          return res.status(404).json({ error: 'User not found' });
        }

        Logger.info(`Updated Slack settings for user ${userId}`);
        if (removed.length > 0) Logger.warn('Dropped stale Slack settings references', { userId, removed });
        return res.json({
          message: 'Slack settings updated successfully',
          slackSettings: updatedUser.slackSettings,
          ...(removed.length > 0 && { removed }),
        });
      } catch (error) {
        if (error instanceof z.ZodError) {
          return res.status(400).json({
            error: 'Invalid settings data',
            details: error.issues,
          });
        }

        // Handle MongoDB duplicate key error (from unique index)
        if (typeof error === 'object' && error !== null && 'code' in error && error.code === 11000) {
          return res.status(409).json({
            error:
              'This Slack Member ID is already linked to another account. Each Slack ID can only be linked to one account.',
          });
        }

        Logger.error('Error updating Slack settings:', error);
        return res.status(500).json({ error: 'Failed to update settings' });
      }
    })
  )
  .get(
    asyncHandler<{}, unknown, unknown, { id?: string }>(async (req, res) => {
      const userId = req.query.id;
      const requestingUserId = req.user?.id;

      // Users can only view their own settings (or admins can view any)
      if (userId !== requestingUserId && !req.user?.isAdmin) {
        return res.status(403).json({ error: 'Not authorized to view these settings' });
      }

      try {
        const user = await User.findById(userId).select('slackSettings');
        if (!user) {
          return res.status(404).json({ error: 'User not found' });
        }

        // slackUserToken is select:false, but a parent-level inclusion projection
        // (.select('slackSettings')) can re-include the child on some Mongoose
        // versions -- strip it unconditionally so the token never reaches the client.
        const { slackUserToken: _token, ...slackSettings } = (user.slackSettings ?? {}) as Record<string, unknown>;
        return res.json({ slackSettings });
      } catch (error) {
        Logger.error('Error fetching Slack settings:', error);
        return res.status(500).json({ error: 'Failed to fetch settings' });
      }
    })
  );

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
