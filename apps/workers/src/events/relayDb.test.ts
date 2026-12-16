import { describe, expect, it, vi } from 'vitest';

const { connectDB } = vi.hoisted(() => ({ connectDB: vi.fn() }));
vi.mock('@bike4mind/db-core', () => ({ connectDB }));
vi.mock('@bike4mind/database', () => ({ loadKeyringInBackground: vi.fn() }));

import { connectRelayDb } from './relayDb';

describe('connectRelayDb', () => {
  it('caps server selection, connection checkout, connect and socket waits on the relay client', async () => {
    await connectRelayDb(2_000);
    expect(connectDB).toHaveBeenCalledExactlyOnceWith('mongodb://localhost:27017/test', expect.anything(), {
      serverSelectionTimeoutMS: 2_000,
      waitQueueTimeoutMS: 2_000,
      connectTimeoutMS: 2_000,
      socketTimeoutMS: 2_000,
      bufferCommands: false,
    });
  });
});
