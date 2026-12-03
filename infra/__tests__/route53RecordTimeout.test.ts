import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

describe('Route 53 record sync wait', () => {
  it('waits 60m on create and update through the global transform', () => {
    const config = readFileSync(join(__dirname, '../../sst.config.ts'), 'utf8');
    const start = config.indexOf('$transform(aws.route53.Record');
    expect(start).toBeGreaterThan(-1);
    const transform = config.slice(start, config.indexOf('});', start));
    expect(transform).toMatch(/create: '60m'/);
    expect(transform).toMatch(/update: '60m'/);
  });
});
