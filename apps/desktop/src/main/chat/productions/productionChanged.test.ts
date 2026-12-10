import { describe, expect, it } from 'vitest';
import { changedProductionId, isProductionTool } from './productionChanged';

const ID = 'c'.repeat(24);

describe('productionChanged', () => {
  it('names only the director tools', () => {
    expect(isProductionTool('production_generate_shot')).toBe(true);
    expect(isProductionTool('production_assemble')).toBe(true);
    expect(isProductionTool('file_read')).toBe(false);
  });

  it('finds the production a session directs, and nothing for any other session', async () => {
    const sessions = {
      get: async (id: string) =>
        (id === 'directed'
          ? { productionId: ID }
          : id === 'bad'
            ? { productionId: '../x' }
            : id === 'plain'
              ? {}
              : null) as never,
    };
    expect(await changedProductionId('directed', sessions)).toBe(ID);
    expect(await changedProductionId('bad', sessions)).toBeNull();
    expect(await changedProductionId('plain', sessions)).toBeNull();
    expect(await changedProductionId('missing', sessions)).toBeNull();
  });
});
