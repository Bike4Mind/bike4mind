import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import mongoose from 'mongoose';
import { createMongoServer } from '../../__test__/createMongoServer';
import { User, userRepository } from './UserModel';
import { mailboxKeyOf } from './mailboxKey';

let server: Awaited<ReturnType<typeof createMongoServer>>;

beforeAll(async () => {
  server = await createMongoServer();
  await mongoose.connect(server.getUri());
  await User.syncIndexes();
});
afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});
beforeEach(async () => {
  await User.deleteMany({});
});

const seed = async (email: string | null) => {
  const user = await User.create({ username: `u-${new mongoose.Types.ObjectId()}`, name: 'Mailbox fixture', email });
  return String(user._id);
};
const storedKeyOf = async (id: string) =>
  (await User.collection.findOne({ _id: new mongoose.Types.ObjectId(id) }))?.mailboxKey;

describe('UserRepository.findSameMailboxPeers', () => {
  it('links two plus-tag aliases of one Gmail inbox to each other', async () => {
    const first = await seed('alex.doe+one@gmail.com');
    const second = await seed('alexdoe+two@googlemail.com');
    await seed('someone.else@gmail.com');

    const peers = await userRepository.findSameMailboxPeers([first, second]);

    expect(peers.get(first)).toEqual([second]);
    expect(peers.get(second)).toEqual([first]);
  });

  it('leaves accounts on different mailboxes and without an email unlinked', async () => {
    const tagged = await seed('pat.lee+a@example.com');
    const other = await seed('patlee@example.com');
    const emailless = await seed(null);

    const peers = await userRepository.findSameMailboxPeers([tagged, other, emailless]);

    expect(peers.size).toBe(0);
  });

  it('links a plus-tag alias at any domain', async () => {
    const tagged = await seed('Pat+news@Example.com');
    const plain = await seed('pat@example.com');

    expect((await userRepository.findSameMailboxPeers([tagged])).get(tagged)).toEqual([plain]);
  });

  it('stores only a hash of the mailbox, never the address', async () => {
    const id = await seed('Alex.Doe+x@Gmail.com');
    const stored = await storedKeyOf(id);

    expect(stored).toBe(mailboxKeyOf('alexdoe@gmail.com'));
    expect(stored).toMatch(/^[0-9a-f]{64}$/);
  });

  it('re-keys the account when an update changes or removes its email', async () => {
    const id = await seed('first@example.com');
    const peer = await seed('second@example.com');

    await User.updateOne({ _id: id }, { $set: { email: 'second+new@outlook.com' } });
    await User.findOneAndUpdate({ _id: peer }, { email: 'Second@outlook.com' });
    expect((await userRepository.findSameMailboxPeers([id])).get(id)).toEqual([peer]);

    await User.updateOne({ _id: id }, { $unset: { email: '' } });
    expect(await storedKeyOf(id)).toBeUndefined();
    expect((await userRepository.findSameMailboxPeers([peer])).get(peer)).toBeUndefined();
  });

  it('finds the peers of an account the backfill has not keyed yet', async () => {
    const keyed = await seed('jo.smith@gmail.com');
    const unkeyed = await seed('placeholder@example.com');
    await User.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(unkeyed) },
      { $set: { email: 'josmith+late@gmail.com' }, $unset: { mailboxKey: '' } }
    );

    expect((await userRepository.findSameMailboxPeers([unkeyed])).get(unkeyed)).toEqual([keyed]);
  });
});
