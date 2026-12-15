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

describe('UserRepository same-mailbox peers', () => {
  it('links two plus-tag aliases of one Gmail inbox to each other', async () => {
    const first = await seed('alex.doe+one@gmail.com');
    const second = await seed('alexdoe+two@googlemail.com');
    await seed('someone.else@gmail.com');

    expect(await userRepository.findSameMailboxPeers(first)).toEqual({ ids: [second], truncated: false });
    expect(await userRepository.findSameMailboxPeers(second)).toEqual({ ids: [first], truncated: false });
    expect(await userRepository.countSameMailboxPeers([first, second])).toEqual(
      new Map([
        [first, 1],
        [second, 1],
      ])
    );
  });

  it('leaves accounts on different mailboxes and without an email unlinked', async () => {
    const tagged = await seed('pat.lee+a@example.com');
    const other = await seed('patlee@example.com');
    const emailless = await seed(null);

    expect((await userRepository.countSameMailboxPeers([tagged, other, emailless])).size).toBe(0);
    expect((await userRepository.findSameMailboxPeers(emailless)).ids).toEqual([]);
  });

  it('links a plus-tag alias at any domain', async () => {
    const tagged = await seed('Pat+news@Example.com');
    const plain = await seed('pat@example.com');

    expect((await userRepository.findSameMailboxPeers(tagged)).ids).toEqual([plain]);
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
    expect((await userRepository.findSameMailboxPeers(id)).ids).toEqual([peer]);

    await User.updateOne({ _id: id }, { $unset: { email: '' } });
    expect(await storedKeyOf(id)).toBeUndefined();
    expect((await userRepository.findSameMailboxPeers(peer)).ids).toEqual([]);
  });

  it('finds the peers of an account the backfill has not keyed yet', async () => {
    const keyed = await seed('jo.smith@gmail.com');
    const unkeyed = await seed('placeholder@example.com');
    await User.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(unkeyed) },
      { $set: { email: 'josmith+late@gmail.com' }, $unset: { mailboxKey: '' } }
    );

    expect((await userRepository.findSameMailboxPeers(unkeyed)).ids).toEqual([keyed]);
    // The unkeyed account is not in the index yet, so its count must not subtract itself.
    expect((await userRepository.countSameMailboxPeers([unkeyed])).get(unkeyed)).toBe(1);
  });

  it('counts each mailbox on its own, so a large group cannot crowd out a small one', async () => {
    const farm = await Promise.all(Array.from({ length: 6 }, (_, n) => seed(`farm+${n}@example.com`)));
    const small = await seed('lee+a@example.com');
    const smallPeer = await seed('lee+b@example.com');

    const counts = await userRepository.countSameMailboxPeers([farm[0], small]);

    expect(counts.get(farm[0])).toBe(5);
    expect(counts.get(small)).toBe(1);
    expect(await userRepository.findSameMailboxPeers(small, 1)).toEqual({ ids: [smallPeer], truncated: false });
  });

  it('lists the oldest peers first and flags a list cut at the limit', async () => {
    const subject = await seed('kim+0@example.com');
    const first = await seed('kim+1@example.com');
    const second = await seed('kim+2@example.com');
    await seed('kim+3@example.com');

    expect(await userRepository.findSameMailboxPeers(subject, 2)).toEqual({ ids: [first, second], truncated: true });
    expect((await userRepository.findSameMailboxPeers(subject, 3)).truncated).toBe(false);
  });
});
