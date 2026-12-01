/**
 * @vitest-environment node
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (file: string) => readFileSync(path.join(REPO_ROOT, file), 'utf8');

// connectDB skips mongoose's on-connect collection and index builds only when this flag is set, so it
// must be set exactly on the deploys that invoke the DatabaseMigrator.
describe('DatabaseMigrator index-build wiring', () => {
  it('sets the flag on every Function only when the deploy runs the migrator', () => {
    const sstConfig = read('sst.config.ts');
    const flag = sstConfig.indexOf("MONGODB_MIGRATOR_BUILDS_INDEXES: 'true'");
    const guard = sstConfig.lastIndexOf('if (migratorRunsOnDeploy) {', flag);

    expect(flag).toBeGreaterThan(-1);
    expect(guard).toBeGreaterThan(-1);
    expect(sstConfig.slice(guard, flag)).toContain('$transform(sst.aws.Function');
    expect(flag).toBeLessThan(sstConfig.indexOf("await import('./infra')"));
  });

  it('invokes the migrator under the same condition and seeds only after it', () => {
    const database = read('infra/database.ts');

    expect(database).toMatch(/const migratorInvocation = migratorRunsOnDeploy\s*\?\s*new aws\.lambda\.Invocation\(/);
    const seeder = database.slice(database.indexOf("'DatabaseSeederInvocation'"));
    expect(seeder).toMatch(/dependsOn:\s*\[migratorInvocation\]/);
  });

  it('reads the flag in connectDB', () => {
    expect(read('b4m-core/db-core/src/utils/mongo.ts')).toContain("MONGODB_MIGRATOR_BUILDS_INDEXES === 'true'");
  });
});
