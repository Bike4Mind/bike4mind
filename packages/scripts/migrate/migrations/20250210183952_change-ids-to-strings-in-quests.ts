import { FabFile, FabFileChunk, Quest } from '@bike4mind/database';
import { type MigrationFile } from './index';

const migration: MigrationFile = {
  id: 20250210183952,
  name: 'change ids to strings in quests',

  up: async () => {
    const [questUpdateResult, fabFileUpdateResult, fabFileChunkUpdateResult] = await Promise.all([
      Quest.updateMany(
        { sessionId: { $type: 'objectId' } },
        [
          {
            $set: {
              sessionId: { $toString: '$sessionId' }, // Convert ObjectIds to strings
            },
          },
        ],
        { updatePipeline: true }
      ),
      FabFile.updateMany(
        { userId: { $type: 'objectId' } },
        [
          {
            $set: {
              userId: { $toString: '$userId' }, // Convert ObjectIds to strings
            },
          },
        ],
        { updatePipeline: true }
      ),
      FabFileChunk.updateMany(
        { fabFileId: { $type: 'objectId' } },
        [
          {
            $set: {
              fabFileId: { $toString: '$fabFileId' }, // Convert ObjectIds to strings
            },
          },
        ],
        { updatePipeline: true }
      ),
    ]);

    console.log(`Quests: matched ${questUpdateResult.matchedCount}, modified ${questUpdateResult.modifiedCount}`);
    console.log(`FabFiles: matched ${fabFileUpdateResult.matchedCount}, modified ${fabFileUpdateResult.modifiedCount}`);
    console.log(
      `FabFileChunks: matched ${fabFileChunkUpdateResult.matchedCount}, modified ${fabFileChunkUpdateResult.modifiedCount}`
    );
  },

  down: async () => {
    const [questUpdateResult, fabFileUpdateResult, fabFileChunkUpdateResult] = await Promise.all([
      Quest.updateMany(
        { sessionId: { $type: 'string' } },
        [
          {
            $set: {
              sessionId: { $toObjectId: '$sessionId' }, // Convert strings back to ObjectIds
            },
          },
        ],
        { updatePipeline: true }
      ),
      FabFile.updateMany(
        { userId: { $type: 'string' } },
        [
          {
            $set: {
              userId: { $toObjectId: '$userId' }, // Convert strings back to ObjectIds
            },
          },
        ],
        { updatePipeline: true }
      ),
      FabFileChunk.updateMany(
        { fabFileId: { $type: 'string' } },
        [
          {
            $set: {
              fabFileId: { $toObjectId: '$fabFileId' }, // Convert strings back to ObjectIds
            },
          },
        ],
        { updatePipeline: true }
      ),
    ]);

    console.log(`Quests: matched ${questUpdateResult.matchedCount}, modified ${questUpdateResult.modifiedCount}`);
    console.log(`FabFiles: matched ${fabFileUpdateResult.matchedCount}, modified ${fabFileUpdateResult.modifiedCount}`);
    console.log(
      `FabFileChunks: matched ${fabFileChunkUpdateResult.matchedCount}, modified ${fabFileChunkUpdateResult.modifiedCount}`
    );
  },
};

export default migration;
