import { describe, expect, it } from 'vitest';
import type { IUserDocument } from '@bike4mind/common';
import { LakeMemorySourceCoverage } from '@bike4mind/database/models/ai/LakeMemorySourceCoverageModel';
import { defineAbilitiesFor as repositoryAbilities } from '@bike4mind/database/ability';
import serverAbilities from './ability';

const receipt = new LakeMemorySourceCoverage({
  dataLakeId: 'lake',
  fabFileId: 'source',
  ownerUserId: 'owner',
  datalakeTag: 'lake:test',
  generation: 'generation',
  fingerprint: 'a'.repeat(64),
  token: 'claim',
  status: 'pending',
});

describe('server-owned lake memory coverage authority', () => {
  for (const [name, actor] of [
    ['anonymous', undefined],
    ['owner', { id: 'owner' }],
    ['other owner', { id: 'other' }],
    ['administrator', { id: 'admin', isAdmin: true }],
    ['API key actor', { id: 'owner', apiKeyInfo: { scopes: ['ai'] } }],
  ] as const) {
    it(`does not grant ${name} generic model reads or writes`, () => {
      for (const ability of [
        serverAbilities(actor as IUserDocument | undefined),
        repositoryAbilities(actor as IUserDocument | undefined),
      ]) {
        for (const operation of ['read', 'create', 'update', 'delete']) {
          expect(ability.can(operation, receipt)).toBe(false);
          expect(ability.can(operation, LakeMemorySourceCoverage)).toBe(false);
        }
      }
    });
  }
});
