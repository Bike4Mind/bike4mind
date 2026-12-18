/**
 * @vitest-environment node
 *
 * infra/ is an SST program and does not load outside `sst`, so this is a text match like
 * remoteMcpIsolation.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { stripComments } from './helpers/infraSource';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (rel: string) => stripComments(readFileSync(path.join(REPO_ROOT, rel), 'utf8'));

describe('reactArtifactTranspiler', () => {
  const source = read('infra/reactArtifactTranspiler.ts');

  it('is the worker entry, declared once, with no VPC, links or secrets', () => {
    expect(source.match(/new sst\.aws\.Function\(/g)).toHaveLength(1);
    expect(source).toContain("'apps/workers/src/publish/reactArtifactTranspiler.handler'");
    expect(source).not.toMatch(/\bvpc\b/i);
    expect(source).not.toMatch(/\blink\b/);
    expect(source).not.toMatch(/\bsecrets\b/);
  });

  // reactBundleRunner fails closed on a hosted runtime without the name, and the invoke needs the grant.
  it('is named to the web server and covered by its invoke grant', () => {
    const web = read('infra/web.ts');
    expect(web).toMatch(/lambdaFunctionNames'[\s\S]*?reactArtifactTranspiler:\s*reactArtifactTranspiler\.name/);
    expect(web).toMatch(/actions:\s*\['lambda:InvokeFunction'\][\s\S]*?reactArtifactTranspiler\.arn/);
  });

  it('forwards its logs to the error monitor', () => {
    expect(read('infra/logMonitor.ts')).toContain('reactArtifactTranspiler.nodes.logGroup');
  });
});
