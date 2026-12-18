import { describe, expect, it } from 'vitest';
import { mongoose } from '@bike4mind/database';
import { CORE_REGISTRY } from './registry/index';
import { RETENTION_ANCHOR_FIELDS, planRetention, retentionCutoff } from './retentionEnforcement';
import { referencesOf } from './registryStructure';

const NOW = new Date('2030-06-15T00:00:00Z');

describe('retentionCutoff', () => {
  it('counts a record-date period back from now', () => {
    expect(retentionCutoff(NOW, 7, 'recordDate')).toEqual(new Date('2023-06-15T00:00:00Z'));
  });

  it('adds a year for a financial-year period, so no year-end expires a record early', () => {
    expect(retentionCutoff(NOW, 10, 'financialYearEnd')).toEqual(new Date('2019-06-15T00:00:00Z'));
  });
});

describe('planRetention on the core registry', () => {
  const plan = planRetention(NOW, CORE_REGISTRY);

  it('leaves only the reference shapes the job does not write yet as gaps', () => {
    const reasons = new Set(plan.gaps.map(gap => gap.reason));
    expect([...reasons].sort()).toEqual(['matchedByEmail', 'partialDocument', 'unsupportedPath']);
  });

  it('withholds a reference whose person stays identifiable through a gap on the same document', () => {
    expect(plan.gaps).toContainEqual({ model: 'AdminApproval', path: 'requestedBy.id', reason: 'partialDocument' });
    expect(plan.targets.map(target => `${target.model}.${target.reference.path}`)).toContain(
      'AdminApproval.decidedBy.id'
    );
  });

  it('enforces the scalar user-id references', () => {
    const enforced = plan.targets.map(target => `${target.model}.${target.reference.path}`);
    expect(enforced).toEqual(expect.arrayContaining(['AdminAuditLog.actor.userId', 'CreditTransaction.ownerId']));
  });

  it('anchors every model on a declared date field', () => {
    for (const [model, field] of Object.entries(RETENTION_ANCHOR_FIELDS)) {
      expect(mongoose.model(model).schema.path(field)?.instance, `${model}.${field}`).toBe('Date');
    }
  });

  it('has no anchor for a model without a policy-retained reference', () => {
    const policyModels = Object.entries(CORE_REGISTRY)
      .filter(([, holder]) =>
        referencesOf(holder).some(
          reference => reference.action === 'retain' && reference.retention.expiresBy === 'policy'
        )
      )
      .map(([model]) => model)
      .sort();
    expect(Object.keys(RETENTION_ANCHOR_FIELDS).sort()).toEqual(policyModels);
  });
});
