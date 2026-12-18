import { hasZeroTierBesideHigher } from '@bike4mind/common';
import { describe, expect, it } from 'vitest';
import { staticPriceBackends } from './adapterPriceLiterals';

describe('static adapter price literals', () => {
  it('never key a 0 tier beside higher tiers: keys are inclusive upper bounds', async () => {
    const models = (await Promise.all(staticPriceBackends().map(backend => backend.getModelInfo()))).flat();
    expect(models.length).toBeGreaterThan(0);
    const offenders = models
      .filter(model => hasZeroTierBesideHigher(Object.keys(model.pricing ?? {})))
      .map(model => String(model.id));
    expect(offenders).toEqual([]);
  });
});
