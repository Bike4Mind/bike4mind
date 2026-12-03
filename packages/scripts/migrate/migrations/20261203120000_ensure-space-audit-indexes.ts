import { SpaceAuditEventModel } from '@bike4mind/database';
import { type MigrationFile } from './index';

const migration: MigrationFile = {
  id: 20261203120000,
  name: 'ensure space audit indexes',

  up: async () => {
    const collection = SpaceAuditEventModel.collection;
    await collection.createIndex({ spaceId: 1, createdAt: -1, _id: -1 });
    await collection.createIndex({ actorUserId: 1, _id: 1 }, { name: 'space_audit_actor_locators' });
    await collection.createIndex(
      { targetUserId: 1, _id: 1 },
      { name: 'space_audit_target_locators', partialFilterExpression: { targetUserId: { $exists: true } } }
    );
  },

  down: async () => {},
};

export default migration;
