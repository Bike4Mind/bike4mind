import { describe, expect, it } from 'vitest';
import {
  marketingDecisionSchema,
  marketingMakePostsSchema,
  marketingProductRefSchema,
  marketingRedoSchema,
  marketingSetEnabledSchema,
  marketingSetProductSchema,
} from './marketing';

const productId = 'a1b2c3d4e5f6';
const productionId = 'a1b2c3d4e5f6a1b2c3d4e5f6';

describe('marketing IPC schemas', () => {
  it('accepts a 12-hex product id', () => {
    expect(marketingProductRefSchema.safeParse({ productId }).success).toBe(true);
  });

  it('refuses a product id that is not 12 hex', () => {
    expect(marketingProductRefSchema.safeParse({ productId: 'A1B2C3D4E5F6' }).success).toBe(false);
    expect(marketingProductRefSchema.safeParse({ productId: 'a1b2c3' }).success).toBe(false);
    expect(marketingProductRefSchema.safeParse({ productId: `${productId}0` }).success).toBe(false);
  });

  it('refuses unknown keys', () => {
    expect(marketingProductRefSchema.safeParse({ productId, extra: 1 }).success).toBe(false);
    expect(marketingSetEnabledSchema.safeParse({ enabled: true, extra: 1 }).success).toBe(false);
  });

  it('bounds the make-posts note', () => {
    expect(marketingMakePostsSchema.safeParse({ productId }).success).toBe(true);
    expect(marketingMakePostsSchema.safeParse({ productId, note: 'x'.repeat(500) }).success).toBe(true);
    expect(marketingMakePostsSchema.safeParse({ productId, note: 'x'.repeat(501) }).success).toBe(false);
  });

  it('refuses a redo with an empty note', () => {
    expect(marketingRedoSchema.safeParse({ productionId, note: '' }).success).toBe(false);
    expect(marketingRedoSchema.safeParse({ productionId, note: 'x'.repeat(501) }).success).toBe(false);
    expect(marketingRedoSchema.safeParse({ productionId, note: 'shorter' }).success).toBe(true);
  });

  it('accepts only approve or reject as a decision', () => {
    expect(marketingDecisionSchema.safeParse({ productionId, decision: 'approve' }).success).toBe(true);
    expect(marketingDecisionSchema.safeParse({ productionId, decision: 'reject', note: 'no' }).success).toBe(true);
    expect(marketingDecisionSchema.safeParse({ productionId, decision: 'maybe' }).success).toBe(false);
    expect(
      marketingDecisionSchema.safeParse({ productionId, decision: 'reject', note: 'x'.repeat(1001) }).success
    ).toBe(false);
  });

  it('requires a boolean for the experiment switch', () => {
    expect(marketingSetEnabledSchema.safeParse({ enabled: false }).success).toBe(true);
    expect(marketingSetEnabledSchema.safeParse({ enabled: 'yes' }).success).toBe(false);
  });

  it('validates the per-product switch strictly', () => {
    expect(marketingSetProductSchema.safeParse({ productId, enabled: true }).success).toBe(true);
    expect(marketingSetProductSchema.safeParse({ productId, enabled: 1 }).success).toBe(false);
    expect(marketingSetProductSchema.safeParse({ productId: 'nope', enabled: true }).success).toBe(false);
    expect(marketingSetProductSchema.safeParse({ productId, enabled: true, extra: 1 }).success).toBe(false);
  });
});
