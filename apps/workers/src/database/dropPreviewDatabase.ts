import { MongoClient } from 'mongodb';
import { Resource } from 'sst';
import { Logger } from '@bike4mind/observability';
import { isPreviewStageName } from '@bike4mind/infra';

interface DropDatabaseInput {
  action: string;
  stage: string;
  isPreview?: boolean;
  timestamp?: number;
}

interface DropDatabaseResult {
  statusCode: number;
  message?: string;
  error?: string;
}

// Uses MongoClient directly instead of @bike4mind/database to avoid importing
// Mongoose models. The barrel export registers all models, and connectDB
// uses autoIndex: true, which races with dropDatabase() to recreate
// collections via background index builds.
export const handler = async (event: DropDatabaseInput): Promise<DropDatabaseResult> => {
  const stage = event.stage || Resource.App.stage;

  // Safety: only preview stage names may be dropped, so 'production' and every other stage is rejected
  if (!isPreviewStageName(stage)) {
    return { statusCode: 400, error: `Refused to drop database for non-preview stage: ${stage}` };
  }

  // Safety: MONGODB_URI must contain %STAGE% placeholder
  const uri = Resource.MONGODB_URI.value;
  if (!uri.includes('%STAGE%')) {
    return { statusCode: 400, error: 'MONGODB_URI does not contain %STAGE% placeholder' };
  }

  const resolvedUri = uri.replaceAll('%STAGE%', stage);
  Logger.info(`Dropping database for stage: ${stage}`);

  const client = new MongoClient(resolvedUri, {
    serverSelectionTimeoutMS: 30000,
    connectTimeoutMS: 30000,
  });

  try {
    await client.connect();
    const db = client.db();

    const collections = await db.collections();
    for (const collection of collections) {
      Logger.info(`Dropping collection: ${collection.collectionName}`);
      await collection.drop();
    }

    await db.dropDatabase();
    Logger.info(`Database cleanup completed for stage: ${stage}`);
    return { statusCode: 200, message: `Dropped database for ${stage}` };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    Logger.error('Database cleanup failed', { error });
    return { statusCode: 500, error: errorMessage };
  } finally {
    await client.close().catch(() => {});
  }
};
