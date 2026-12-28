import type { IUserApiKeyMetadata } from '@bike4mind/common';
import { User } from '@bike4mind/database';
import type { PipelineStage } from 'mongoose';

export const HOUR_MS = 60 * 60 * 1000;
const OAUTH_EXCHANGE_SOURCE = 'oauth-exchange' satisfies IUserApiKeyMetadata['createdFrom'];

/**
 * UserApiKey aggregation stages selecting the keys the hourly census counts as a new account's key, each with
 * its account as `owner`. The one definition behind the NewAccountApiKeys metric (./accountCreationMetrics.ts)
 * and the account list on its alarm (../events/newAccountKeysDetail.ts).
 */
export function newAccountKeyStages(since: Date, until: Date) {
  return [
    {
      $match: {
        createdAt: { $gte: since, $lt: until },
        // Each AI-token exchange revokes the previous key and mints a short-lived one, so a single federated-app
        // session would count several times an hour. Same pool split as UserApiKeyRepository's exchange filters.
        'metadata.createdFrom': { $ne: OAUTH_EXCHANGE_SOURCE },
      },
    },
    { $addFields: { ownerId: { $convert: { input: '$userId', to: 'objectId', onError: null, onNull: null } } } },
    {
      $lookup: {
        from: User.collection.name,
        localField: 'ownerId',
        foreignField: '_id',
        as: 'owner',
      },
    },
    { $unwind: '$owner' },
    {
      $match: {
        // Test personas are synthetic but anyone holding the mint key can create them, so they still count.
        $or: [{ 'owner.isSynthetic': { $ne: true } }, { 'owner.isPersona': true }],
        'owner.isSystem': { $ne: true },
        'owner.createdAt': { $type: 'date' },
        $expr: {
          $and: [
            { $gte: ['$createdAt', '$owner.createdAt'] },
            { $lt: [{ $subtract: ['$createdAt', '$owner.createdAt'] }, 24 * HOUR_MS] },
          ],
        },
      },
    },
  ] satisfies PipelineStage[];
}
