import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MongoMemoryServer } from 'mongodb-memory-server';
import mongooseLeanVirtuals from 'mongoose-lean-virtuals';
import { createMongoServer } from '../__test__/createMongoServer';
import { mongoose, SreErrorTrackingModel, sreErrorTrackingRepository } from '../index';

let server: MongoMemoryServer;

beforeAll(async () => {
  server = await createMongoServer();
  await mongoose.connect(server.getUri(), { autoIndex: false });
});

afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});

describe('models loaded through the package root', () => {
  it('all carry mongoose-lean-virtuals', () => {
    // Schema#plugins is untyped in mongoose's declarations; it lists every plugin applied at compile.
    const missing = mongoose
      .modelNames()
      .filter(name => {
        const { plugins } = mongoose.model(name).schema as unknown as { plugins: Array<{ fn: unknown }> };
        return !plugins.some(plugin => plugin.fn === mongooseLeanVirtuals);
      })
      .sort();
    expect(mongoose.modelNames().length).toBeGreaterThan(100);
    expect(missing).toEqual([]);
  });

  it('return the id virtual from lean({ virtuals: true }) reads', async () => {
    const created = await SreErrorTrackingModel.create({
      errorFingerprint: 'lean-virtuals-fingerprint',
      source: 'CLOUDWATCH',
      sourceRef: 'lean-virtuals-ref',
      status: 'detected',
    });
    const expectedId = String(created._id);

    const full = await sreErrorTrackingRepository.findFullById(expectedId);
    expect(full?.id).toBe(expectedId);

    const recent = await sreErrorTrackingRepository.findRecent();
    expect(recent.map(doc => doc.id)).toEqual([expectedId]);
  });
});
