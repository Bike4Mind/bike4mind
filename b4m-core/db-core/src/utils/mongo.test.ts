import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import mongoose from 'mongoose';
import { Logger } from '@bike4mind/observability';
import { ChunkClaimLostError } from '@bike4mind/common';
import {
  compareMongoIds,
  convertId,
  convertIds,
  usableObjectIds,
  mongoExportedRecordConverter,
  isTransientTransactionError,
  isStaleSessionClientError,
  isConnectionLostError,
  isMongoNetworkError,
  withTransaction,
  softDeletePlugin,
  outsideTransaction,
} from './mongo';

describe('MongoDB Utility Functions', () => {
  describe('compareMongoIds', () => {
    it('should return true for matching IDs in different formats', () => {
      const objectId = new mongoose.Types.ObjectId();
      const stringId = objectId.toString();

      expect(compareMongoIds(objectId, stringId)).toBe(true);
      expect(compareMongoIds(stringId, objectId)).toBe(true);
      expect(compareMongoIds(stringId, stringId)).toBe(true);
    });

    it('should return false for different IDs', () => {
      const id1 = new mongoose.Types.ObjectId();
      const id2 = new mongoose.Types.ObjectId();

      expect(compareMongoIds(id1, id2)).toBe(false);
    });
  });

  describe('convertId', () => {
    it('should convert string ID to ObjectId', () => {
      const objectId = new mongoose.Types.ObjectId();
      const stringId = objectId.toString();

      expect(convertId(stringId)).toEqual(objectId);
    });

    it('should return same ObjectId when passed an ObjectId', () => {
      const objectId = new mongoose.Types.ObjectId();

      expect(convertId(objectId)).toBe(objectId);
    });
  });

  describe('convertIds', () => {
    it('should convert array of string IDs to ObjectIds', () => {
      const objectId1 = new mongoose.Types.ObjectId();
      const objectId2 = new mongoose.Types.ObjectId();
      const stringIds = [objectId1.toString(), objectId2.toString()];

      expect(convertIds(stringIds)).toEqual([objectId1, objectId2]);
    });
  });

  describe('mongoExportedRecordConverter', () => {
    it('should convert $oid to ObjectId', () => {
      const objectId = new mongoose.Types.ObjectId();
      const input = { _id: { $oid: objectId.toString() } };
      const expected = { _id: objectId };

      expect(mongoExportedRecordConverter(input)).toEqual(expected);
    });

    it('should convert $date to Date', () => {
      const date = new Date('2024-01-01');
      const input = { createdAt: { $date: { $numberLong: date.getTime().toString() } } };
      const expected = { createdAt: date };

      expect(mongoExportedRecordConverter(input)).toEqual(expected);
    });

    it('should handle nested objects and arrays', () => {
      const objectId = new mongoose.Types.ObjectId();
      const date = new Date('2024-01-01');
      const input = {
        _id: { $oid: objectId.toString() },
        items: [{ date: { $date: { $numberLong: date.getTime().toString() } } }],
        nested: {
          ref: { $oid: objectId.toString() },
        },
      };
      const expected = {
        _id: objectId,
        items: [{ date }],
        nested: { ref: objectId },
      };

      expect(mongoExportedRecordConverter(input)).toEqual(expected);
    });
  });

  describe('isStaleSessionClientError', () => {
    it('matches the driver refusal of a session from another MongoClient', () => {
      const error = Object.assign(new Error('ClientSession must be from the same MongoClient'), {
        name: 'MongoInvalidArgumentError',
      });
      expect(isStaleSessionClientError(error)).toBe(true);
    });

    it('does not match other driver argument errors, other errors, or non-errors', () => {
      const other = Object.assign(new Error('Invalid read preference'), { name: 'MongoInvalidArgumentError' });
      const sameText = new Error('ClientSession must be from the same MongoClient');
      expect(isStaleSessionClientError(other)).toBe(false);
      expect(isStaleSessionClientError(sameText)).toBe(false);
      expect(isStaleSessionClientError(null)).toBe(false);
      expect(isStaleSessionClientError('ClientSession must be from the same MongoClient')).toBe(false);
    });

    it('does not match another argument error that quotes the driver message', () => {
      const error = new mongoose.mongo.MongoInvalidArgumentError(
        'Unexpected error: ClientSession must be from the same MongoClient'
      );
      expect(isStaleSessionClientError(error)).toBe(false);
    });
  });

  describe('isTransientTransactionError', () => {
    it('should return true for WriteConflict (code 112)', () => {
      const error = { code: 112, message: 'Write conflict' };
      expect(isTransientTransactionError(error)).toBe(true);
    });

    it('should return true for NoSuchTransaction (code 251)', () => {
      const error = { code: 251, message: 'Transaction was aborted' };
      expect(isTransientTransactionError(error)).toBe(true);
    });

    it('should return true for error with TransientTransactionError label', () => {
      const error = {
        code: 999,
        errorLabels: ['TransientTransactionError'],
        message: 'Some transient error',
      };
      expect(isTransientTransactionError(error)).toBe(true);
    });

    it('should return true for WriteConflict with TransientTransactionError label', () => {
      const error = {
        code: 112,
        errorLabels: ['TransientTransactionError'],
        message: 'Write conflict during plan execution',
      };
      expect(isTransientTransactionError(error)).toBe(true);
    });

    it('should return false for validation errors', () => {
      const error = { code: 121, message: 'Document failed validation' };
      expect(isTransientTransactionError(error)).toBe(false);
    });

    it('should return false for authentication errors', () => {
      const error = { code: 18, message: 'Authentication failed' };
      expect(isTransientTransactionError(error)).toBe(false);
    });

    it('should return false for duplicate key errors', () => {
      const error = { code: 11000, message: 'Duplicate key error' };
      expect(isTransientTransactionError(error)).toBe(false);
    });

    it('should return false for null', () => {
      expect(isTransientTransactionError(null)).toBe(false);
    });

    it('should return false for undefined', () => {
      expect(isTransientTransactionError(undefined)).toBe(false);
    });

    it('should return false for non-object errors', () => {
      expect(isTransientTransactionError('error string')).toBe(false);
      expect(isTransientTransactionError(123)).toBe(false);
    });

    // #1802 Phase 2 T5: a lost chunk claim is a benign no-op the caller must NOT retry as
    // transient - it carries no MongoDB errorLabels/code, so this must return false, or
    // withTransaction would retry (and then eventually rethrow) a condition that will never
    // resolve differently on retry - the successor already owns the claim.
    it('should return false for ChunkClaimLostError', () => {
      expect(isTransientTransactionError(new ChunkClaimLostError('file-1'))).toBe(false);
    });

    it('should return false for errors without code or labels', () => {
      const error = { message: 'Generic error' };
      expect(isTransientTransactionError(error)).toBe(false);
    });
  });

  describe('isConnectionLostError', () => {
    it("matches mongoose's command-buffering timeout", () => {
      const error = Object.assign(new Error('Connection operation buffering timed out after 10000ms'), {
        name: 'MongooseError',
      });
      expect(isConnectionLostError(error)).toBe(true);
    });

    it('matches driver server-selection and network errors by name', () => {
      for (const name of [
        'MongoServerSelectionError',
        'MongoNetworkError',
        'MongoNetworkTimeoutError',
        'MongoPoolClearedError',
      ]) {
        expect(isConnectionLostError(Object.assign(new Error('x'), { name }))).toBe(true);
      }
    });

    it('does not match other errors', () => {
      expect(isConnectionLostError(Object.assign(new Error('Validation failed'), { name: 'MongooseError' }))).toBe(
        false
      );
      expect(isConnectionLostError({ code: 11000, message: 'Duplicate key error' })).toBe(false);
      expect(isConnectionLostError(new ChunkClaimLostError('ff1'))).toBe(false);
      expect(isConnectionLostError(null)).toBe(false);
    });
  });

  describe('isMongoNetworkError', () => {
    it('matches socket-level driver errors by name', () => {
      for (const name of ['MongoNetworkError', 'MongoNetworkTimeoutError', 'MongoPoolClearedError']) {
        expect(isMongoNetworkError(Object.assign(new Error('x'), { name }))).toBe(true);
      }
    });

    it('does not match server selection, which has already waited its full timeout', () => {
      expect(isMongoNetworkError(Object.assign(new Error('x'), { name: 'MongoServerSelectionError' }))).toBe(false);
    });

    it('does not match server-side or non-Mongo errors', () => {
      expect(isMongoNetworkError(Object.assign(new Error('x'), { name: 'MongoServerError', code: 50 }))).toBe(false);
      expect(isMongoNetworkError(new Error('boom'))).toBe(false);
      expect(isMongoNetworkError(null)).toBe(false);
    });
  });

  describe('softDeletePlugin', () => {
    let schema: mongoose.Schema;
    let mockUpdateOne: ReturnType<typeof vi.fn>;
    let mockUpdateMany: ReturnType<typeof vi.fn>;
    let mockHardDeleteOne: ReturnType<typeof vi.fn>;
    let fakeThis: {
      collection: {
        updateOne: typeof mockUpdateOne;
        updateMany: typeof mockUpdateMany;
        deleteOne: typeof mockHardDeleteOne;
      };
    };

    beforeEach(() => {
      mockUpdateOne = vi.fn().mockResolvedValue({ modifiedCount: 1 });
      mockUpdateMany = vi.fn().mockResolvedValue({ modifiedCount: 2 });
      mockHardDeleteOne = vi.fn().mockResolvedValue({ deletedCount: 1 });
      fakeThis = {
        collection: {
          updateOne: mockUpdateOne,
          updateMany: mockUpdateMany,
          deleteOne: mockHardDeleteOne,
        },
      };
      schema = new mongoose.Schema({});
      softDeletePlugin(schema);
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('deleteOne: casts bare string _id to ObjectId before hitting the raw driver', async () => {
      const id = new mongoose.Types.ObjectId();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- calling static as plain fn to inject fake `this`
      await (schema.statics.deleteOne as any).call(fakeThis, { _id: id.toString() });
      const [passedFilter] = mockUpdateOne.mock.calls[0];
      expect(passedFilter._id).toBeInstanceOf(mongoose.Types.ObjectId);
      expect(passedFilter._id).toEqual(id);
    });

    it('deleteMany: casts string IDs inside $in to ObjectId', async () => {
      const id = new mongoose.Types.ObjectId();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- calling static as plain fn to inject fake `this`
      await (schema.statics.deleteMany as any).call(fakeThis, { _id: { $in: [id.toString()] } });
      const [passedFilter] = mockUpdateMany.mock.calls[0];
      expect(passedFilter._id.$in[0]).toBeInstanceOf(mongoose.Types.ObjectId);
      expect(passedFilter._id.$in[0]).toEqual(id);
    });

    it('deleteMany: idempotent — mixed ObjectId + string in $in both become ObjectId', async () => {
      const id1 = new mongoose.Types.ObjectId();
      const id2 = new mongoose.Types.ObjectId();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- calling static as plain fn to inject fake `this`
      await (schema.statics.deleteMany as any).call(fakeThis, { _id: { $in: [id1, id2.toString()] } });
      const [passedFilter] = mockUpdateMany.mock.calls[0];
      expect(passedFilter._id.$in[0]).toBeInstanceOf(mongoose.Types.ObjectId);
      expect(passedFilter._id.$in[1]).toBeInstanceOf(mongoose.Types.ObjectId);
      expect(passedFilter._id.$in[0]).toEqual(id1);
      expect(passedFilter._id.$in[1]).toEqual(id2);
    });

    it('deleteMany: filter without _id passes through without modification', async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- calling static as plain fn to inject fake `this`
      await (schema.statics.deleteMany as any).call(fakeThis, { userId: 'some-user' });
      const [passedFilter] = mockUpdateMany.mock.calls[0];
      expect(passedFilter._id).toBeUndefined();
      expect(passedFilter.userId).toBe('some-user');
    });

    it('deleteOne: hardDelete option skips soft-delete but still casts _id to ObjectId', async () => {
      const id = new mongoose.Types.ObjectId();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- calling static as plain fn to inject fake `this`
      await (schema.statics.deleteOne as any).call(fakeThis, { _id: id.toString() }, { hardDelete: true });
      expect(mockHardDeleteOne).toHaveBeenCalledTimes(1);
      expect(mockUpdateOne).not.toHaveBeenCalled();
      const [passedFilter] = mockHardDeleteOne.mock.calls[0];
      expect(passedFilter._id).toBeInstanceOf(mongoose.Types.ObjectId);
      expect(passedFilter._id).toEqual(id);
    });

    it('deleteMany: hardDelete option skips soft-delete but still casts _id.$in to ObjectId', async () => {
      const id = new mongoose.Types.ObjectId();
      const mockHardDeleteMany = vi.fn().mockResolvedValue({ deletedCount: 1 });
      const fakeThisWithHardDeleteMany = {
        collection: { ...fakeThis.collection, deleteMany: mockHardDeleteMany },
      };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- calling static as plain fn to inject fake `this`
      await (schema.statics.deleteMany as any).call(
        fakeThisWithHardDeleteMany,
        { _id: { $in: [id.toString()] } },
        { hardDelete: true }
      );
      expect(mockHardDeleteMany).toHaveBeenCalledTimes(1);
      expect(mockUpdateMany).not.toHaveBeenCalled();
      const [passedFilter] = mockHardDeleteMany.mock.calls[0];
      expect(passedFilter._id.$in[0]).toBeInstanceOf(mongoose.Types.ObjectId);
      expect(passedFilter._id.$in[0]).toEqual(id);
    });

    it('deleteMany: casts _id.$ne string to ObjectId', async () => {
      const id = new mongoose.Types.ObjectId();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- calling static as plain fn to inject fake `this`
      await (schema.statics.deleteMany as any).call(fakeThis, { _id: { $ne: id.toString() } });
      const [passedFilter] = mockUpdateMany.mock.calls[0];
      expect(passedFilter._id.$ne).toBeInstanceOf(mongoose.Types.ObjectId);
      expect(passedFilter._id.$ne).toEqual(id);
    });

    it('deleteMany: recurses into $or and casts nested _id string to ObjectId', async () => {
      const id = new mongoose.Types.ObjectId();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- calling static as plain fn to inject fake `this`
      await (schema.statics.deleteMany as any).call(fakeThis, {
        $or: [{ _id: id.toString() }, { userId: 'some-user' }],
      });
      const [passedFilter] = mockUpdateMany.mock.calls[0];
      expect(passedFilter.$or[0]._id).toBeInstanceOf(mongoose.Types.ObjectId);
      expect(passedFilter.$or[0]._id).toEqual(id);
      expect(passedFilter.$or[1].userId).toBe('some-user');
    });

    describe('updatedAt on a timestamped schema', () => {
      // Calls the static as a plain function to inject a fake `this`.
      const callStatic = (target: mongoose.Schema, name: 'deleteOne' | 'deleteMany') =>
        (target.statics[name] as (this: unknown, filter: object) => Promise<unknown>).call(fakeThis, { userId: 'u' });

      it('deleteOne and deleteMany set updatedAt alongside deletedAt', async () => {
        const timestamped = new mongoose.Schema({}, { timestamps: true });
        softDeletePlugin(timestamped);
        await callStatic(timestamped, 'deleteOne');
        await callStatic(timestamped, 'deleteMany');
        for (const [, update] of [mockUpdateOne.mock.calls[0], mockUpdateMany.mock.calls[0]]) {
          expect(update.$set.deletedAt).toBeInstanceOf(Date);
          expect(update.$set.updatedAt).toEqual(update.$set.deletedAt);
        }
      });

      it('uses a renamed updatedAt path', async () => {
        const renamed = new mongoose.Schema({}, { timestamps: { updatedAt: 'modifiedAt' } });
        softDeletePlugin(renamed);
        await callStatic(renamed, 'deleteOne');
        const [, update] = mockUpdateOne.mock.calls[0];
        expect(update.$set.modifiedAt).toBeInstanceOf(Date);
        expect(update.$set.updatedAt).toBeUndefined();
      });

      it('leaves updatedAt alone without timestamps or with updatedAt disabled', async () => {
        const createdOnly = new mongoose.Schema({}, { timestamps: { updatedAt: false } });
        softDeletePlugin(createdOnly);
        await callStatic(schema, 'deleteOne');
        await callStatic(createdOnly, 'deleteMany');
        expect(Object.keys(mockUpdateOne.mock.calls[0][1].$set)).toEqual(['deletedAt']);
        expect(Object.keys(mockUpdateMany.mock.calls[0][1].$set)).toEqual(['deletedAt']);
      });
    });
  });

  describe('withTransaction retry behavior', () => {
    let mockTransaction: ReturnType<typeof vi.fn<typeof mongoose.connection.transaction>>;

    beforeEach(() => {
      mockTransaction = vi.fn<typeof mongoose.connection.transaction>();
      vi.spyOn(mongoose.connection, 'transaction').mockImplementation(mockTransaction);
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('should succeed on first attempt without retry', async () => {
      mockTransaction.mockResolvedValueOnce('success');

      const result = await withTransaction(async () => 'success');

      expect(result).toBe('success');
      expect(mockTransaction).toHaveBeenCalledTimes(1);
    });

    it('should retry on transient error and succeed', async () => {
      const transientError = { code: 112, errorLabels: ['TransientTransactionError'] };
      mockTransaction.mockRejectedValueOnce(transientError).mockResolvedValueOnce('success after retry');

      const result = await withTransaction(async () => 'success after retry');

      expect(result).toBe('success after retry');
      expect(mockTransaction).toHaveBeenCalledTimes(2);
    });

    it('should throw after max retries exhausted', async () => {
      const transientError = { code: 112, errorLabels: ['TransientTransactionError'], message: 'WriteConflict' };
      mockTransaction.mockRejectedValue(transientError);

      await expect(withTransaction(async () => 'never', { maxRetries: 2 })).rejects.toEqual(transientError);

      // Initial attempt + 2 retries = 3 calls
      expect(mockTransaction).toHaveBeenCalledTimes(3);
    });

    it('should not retry non-transient errors', async () => {
      const permanentError = { code: 11000, message: 'Duplicate key error' };
      mockTransaction.mockRejectedValue(permanentError);

      await expect(withTransaction(async () => 'never')).rejects.toEqual(permanentError);

      // Should fail immediately without retries
      expect(mockTransaction).toHaveBeenCalledTimes(1);
    });

    it('should respect custom maxRetries option', async () => {
      const transientError = { code: 112, errorLabels: ['TransientTransactionError'] };
      mockTransaction.mockRejectedValue(transientError);

      await expect(withTransaction(async () => 'never', { maxRetries: 1 })).rejects.toEqual(transientError);

      // Initial attempt + 1 retry = 2 calls
      expect(mockTransaction).toHaveBeenCalledTimes(2);
    });

    describe('session from a replaced client', () => {
      const uri = 'mongodb://127.0.0.1:27017';
      const staleSession = () =>
        new mongoose.mongo.MongoInvalidArgumentError('ClientSession must be from the same MongoClient');
      let currentClient: mongoose.mongo.MongoClient;

      beforeEach(() => {
        currentClient = new mongoose.mongo.MongoClient(uri);
        vi.spyOn(mongoose.connection, 'getClient').mockImplementation(() => currentClient);
        mockTransaction.mockImplementation(work => currentClient.withSession(work));
      });

      function replaceClientAndReject(error = staleSession()) {
        currentClient = new mongoose.mongo.MongoClient(uri);
        throw error;
      }

      function writeAfterSwap() {
        return vi
          .fn<() => Promise<string>>()
          .mockImplementationOnce(async () => replaceClientAndReject())
          .mockResolvedValue('recorded');
      }

      it('does not replay a callback on a client mismatch when the transaction client has not changed', async () => {
        const error = staleSession();
        const write = vi.fn().mockRejectedValue(error);

        await expect(withTransaction(write)).rejects.toBe(error);
        expect(write).toHaveBeenCalledTimes(1);
      });

      it('retries on a fresh session and succeeds', async () => {
        const startClient = currentClient;
        const write = vi
          .fn(async (session: mongoose.mongo.ClientSession) => {
            expect(session).toBeInstanceOf(mongoose.mongo.ClientSession);
            expect(currentClient).not.toBe(startClient);
            return 'recorded';
          })
          .mockImplementationOnce(async () => replaceClientAndReject());

        await expect(withTransaction(write)).resolves.toBe('recorded');
        expect(mockTransaction).toHaveBeenCalledTimes(2);
        expect(write.mock.calls[0]?.[0]).not.toBe(write.mock.calls[1]?.[0]);
      });

      it('waits for the replacement client to connect before opening the new session', async () => {
        const order: string[] = [];
        vi.spyOn(mongoose.connection, 'asPromise').mockImplementation(async () => {
          order.push('connected');
          return mongoose.connection;
        });
        const write = vi
          .fn(async () => {
            order.push('retry');
            return 'recorded';
          })
          .mockImplementationOnce(async () => {
            order.push('stale');
            return replaceClientAndReject();
          });

        await withTransaction(write);
        expect(order).toEqual(['stale', 'connected', 'retry']);
      });

      it('retries again if the replacement client cannot connect', async () => {
        vi.spyOn(mongoose.connection, 'asPromise').mockRejectedValue(new Error('connect failed'));
        await expect(withTransaction(writeAfterSwap())).resolves.toBe('recorded');
      });

      it('reports the retry to the global logger when the caller passes none', async () => {
        const warn = vi.spyOn(Logger, 'warn').mockImplementation(() => undefined);
        await withTransaction(writeAfterSwap());
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('replaced MongoClient'), {
          attempt: 1,
          maxRetries: 2,
        });
      });

      it('reports the retry to the caller logger when one is passed', async () => {
        const globalWarn = vi.spyOn(Logger, 'warn').mockImplementation(() => undefined);
        const logger = { warn: vi.fn(), info: vi.fn(), debug: vi.fn() } as unknown as Logger;
        await withTransaction(writeAfterSwap(), { logger });
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('replaced MongoClient'), expect.anything());
        expect(globalWarn).not.toHaveBeenCalled();
      });

      it('gives up after maxRetries and surfaces the driver error', async () => {
        const error = staleSession();

        await expect(withTransaction(async () => replaceClientAndReject(error), { maxRetries: 1 })).rejects.toBe(error);
        expect(mockTransaction).toHaveBeenCalledTimes(2);
      });
    });

    describe('connection loss', () => {
      const bufferingTimeout = Object.assign(new Error('Connection operation buffering timed out after 10000ms'), {
        name: 'MongooseError',
      });
      let ping: ReturnType<typeof vi.fn>;

      // Captures the delays scheduled by the backoff, and runs them immediately. Recovery from a lost
      // connection is driven by the ping, not by a wait, so this stays empty on that path.
      const spyOnRetryDelays = (): number[] => {
        const delays: number[] = [];
        vi.spyOn(global, 'setTimeout').mockImplementation((fn: () => void, delay?: number) => {
          if (delay && delay > 0) delays.push(delay);
          fn();
          return 0 as unknown as NodeJS.Timeout;
        });
        return delays;
      };

      beforeEach(() => {
        ping = vi.fn(async () => ({ ok: 1 }));
        vi.spyOn(mongoose.connection, 'getClient').mockReturnValue({
          db: () => ({ command: ping }),
        } as unknown as ReturnType<typeof mongoose.connection.getClient>);
      });

      it('re-checks the servers and retries without a backoff delay when asked to', async () => {
        const delays = spyOnRetryDelays();
        mockTransaction.mockRejectedValueOnce(bufferingTimeout).mockResolvedValueOnce('committed');

        await expect(withTransaction(async () => 'committed', { retryOnConnectionLoss: true })).resolves.toBe(
          'committed'
        );
        expect(ping).toHaveBeenCalledWith({ ping: 1 });
        expect(mockTransaction).toHaveBeenCalledTimes(2);
        expect(delays).toEqual([]);
      });

      it('shares the retry budget between a transient error and a lost connection', async () => {
        const transientError = { code: 112, errorLabels: ['TransientTransactionError'] };
        const delays = spyOnRetryDelays();

        mockTransaction
          .mockRejectedValueOnce(transientError)
          .mockRejectedValueOnce(bufferingTimeout)
          .mockResolvedValueOnce('committed');

        await expect(withTransaction(async () => 'committed', { retryOnConnectionLoss: true })).resolves.toBe(
          'committed'
        );

        // Three attempts is the default budget; only the transient error waits out a backoff.
        expect(mockTransaction).toHaveBeenCalledTimes(3);
        expect(delays).toHaveLength(1);
        expect(ping).toHaveBeenCalledTimes(1);
      });

      it('still retries when the ping itself fails', async () => {
        ping.mockRejectedValueOnce(new Error('server selection timed out'));
        mockTransaction.mockRejectedValueOnce(bufferingTimeout).mockResolvedValueOnce('committed');

        await expect(withTransaction(async () => 'committed', { retryOnConnectionLoss: true })).resolves.toBe(
          'committed'
        );
        expect(mockTransaction).toHaveBeenCalledTimes(2);
      });

      it('gives up after maxRetries', async () => {
        mockTransaction.mockRejectedValue(bufferingTimeout);

        await expect(withTransaction(async () => 'never', { retryOnConnectionLoss: true, maxRetries: 1 })).rejects.toBe(
          bufferingTimeout
        );
        expect(mockTransaction).toHaveBeenCalledTimes(2);
      });

      it('is not retried unless asked for', async () => {
        mockTransaction.mockRejectedValue(bufferingTimeout);

        await expect(withTransaction(async () => 'never')).rejects.toBe(bufferingTimeout);
        expect(mockTransaction).toHaveBeenCalledTimes(1);
        expect(ping).not.toHaveBeenCalled();
      });

      it('propagates a lost commit response even when connection loss retries are enabled', async () => {
        const error = new mongoose.mongo.MongoNetworkError('Lost the commit response');
        error.addErrorLabel('UnknownTransactionCommitResult');
        mockTransaction.mockRejectedValueOnce(error);

        await expect(withTransaction(async () => 'written', { retryOnConnectionLoss: true })).rejects.toBe(error);
        expect(mockTransaction).toHaveBeenCalledTimes(1);
        expect(ping).not.toHaveBeenCalled();
      });
    });

    it('should apply jitter to retry delays (delays are not identical)', async () => {
      const transientError = { code: 112, errorLabels: ['TransientTransactionError'] };
      const delays: number[] = [];

      // Spy on setTimeout to capture delays
      vi.spyOn(global, 'setTimeout').mockImplementation((fn: () => void, delay?: number) => {
        if (delay && delay > 0) {
          delays.push(delay);
        }
        // Execute immediately for test speed
        fn();
        return 0 as unknown as NodeJS.Timeout;
      });

      mockTransaction
        .mockRejectedValueOnce(transientError)
        .mockRejectedValueOnce(transientError)
        .mockResolvedValueOnce('success');

      await withTransaction(async () => 'success');

      // Restore setTimeout
      vi.mocked(global.setTimeout).mockRestore();

      // Should have 2 delays (for 2 retries)
      expect(delays.length).toBe(2);

      // Base delays are 100ms and 200ms, with 25% jitter
      // First delay: 100 + (0-25) = 100-125ms
      // Second delay: 200 + (0-50) = 200-250ms
      expect(delays[0]).toBeGreaterThanOrEqual(100);
      expect(delays[0]).toBeLessThanOrEqual(125);
      expect(delays[1]).toBeGreaterThanOrEqual(200);
      expect(delays[1]).toBeLessThanOrEqual(250);
    });
  });
});

describe('outsideTransaction', () => {
  type Als = { run<R>(store: unknown, callback: () => R): R; getStore(): unknown };
  // index.ts turns this on for every import of the package; this file imports ./mongo directly.
  mongoose.set('transactionAsyncLocalStorage', true);
  const als = (mongoose as unknown as { transactionAsyncLocalStorage: Als }).transactionAsyncLocalStorage;

  it('runs its callback, across awaits, with no ambient transaction session, and leaves the caller its own', async () => {
    const store = { session: { id: 'session-1' } };
    await als.run(store, async () => {
      const inside = await outsideTransaction(async () => {
        await Promise.resolve();
        return als.getStore();
      });
      expect(inside).toBeUndefined();
      expect(als.getStore()).toBe(store);
    });
  });

  it('passes the callback result and rejection through', async () => {
    await expect(outsideTransaction(async () => 42)).resolves.toBe(42);
    await expect(
      outsideTransaction(async () => {
        throw new Error('refused');
      })
    ).rejects.toThrow('refused');
  });
});

describe('usableObjectIds', () => {
  const GOOD = '507f1f77bcf86cd799439011';
  const JUNK = 'legacy-uuid-not-an-objectid';
  const logger = () => ({ warn: vi.fn() });

  it('keeps only the ids that can address a row', () => {
    expect(usableObjectIds([GOOD, JUNK, '0123456789ab'], 'FabFileModel', logger())).toEqual([GOOD]);
  });

  it('accepts uppercase hex, a valid ObjectId rendering', () => {
    const upper = GOOD.toUpperCase();
    expect(usableObjectIds([upper], 'FabFileModel', logger())).toEqual([upper]);
  });

  /**
   * These are optional document fields, so a caller can hand over `undefined`. Before the guard
   * existed, `_id: { $in: undefined }` returned nothing; it must not start throwing a TypeError.
   */
  it.each([
    ['an undefined field', undefined],
    ['an empty array', [] as string[]],
  ])('returns nothing and stays quiet for %s', (_label, input) => {
    const log = logger();
    expect(usableObjectIds(input, 'FabFileModel', log)).toEqual([]);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('names what it skipped, and the label of the caller that skipped it', () => {
    const log = logger();
    usableObjectIds([GOOD, JUNK], 'SessionModel.findAllByIds', log);
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('[SessionModel.findAllByIds]'), {
      received: 2,
      usable: 1,
      skipped: [JUNK],
    });
  });

  // `usable: 0` is what tells a log reader the caller dropped the arm outright rather than
  // emitting an `$in: []`; a query result cannot distinguish those two, so the counts are the
  // only signal. See DataLakeModel.accessArms.test.ts for the arm-shape half of that pin.
  it('reports usable: 0 when nothing survives, so a suppressed arm is visible in the log', () => {
    const log = logger();
    usableObjectIds([JUNK], 'DataLakeModel.orgGrantArms', log);
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('[DataLakeModel.orgGrantArms]'), {
      received: 1,
      usable: 0,
      skipped: [JUNK],
    });
  });

  it('stays quiet when every id is usable', () => {
    const log = logger();
    usableObjectIds([GOOD], 'FabFileModel', log);
    expect(log.warn).not.toHaveBeenCalled();
  });
});
