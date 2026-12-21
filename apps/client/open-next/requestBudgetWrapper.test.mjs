// @vitest-environment node
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { it } from 'vitest';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
it('bundles the pinned adapter and shares the invocation budget with a separately bundled consumer', async () => {
  const root = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
  const appRequire = createRequire(join(root, 'apps/client/package.json'));
  const version = readFileSync(join(root, 'infra/web.ts'), 'utf8').match(/const openNextVersion = '([^']+)'/)?.[1];
  assert.equal(version, '4.2.2');
  assert.equal(
    JSON.parse(readFileSync(join(root, 'apps/client/package.json'), 'utf8')).devDependencies['@opennextjs/aws'],
    version
  );
  const openNext = appRequire.resolve('@opennextjs/aws/build/compileConfig.js');
  const { compileOpenNextConfigNode } = await import(pathToFileURL(openNext));
  const { buildSync } = createRequire(openNext)('esbuild');
  const dir = mkdtempSync(join(tmpdir(), 'b4m-request-budget-adapter-'));
  try {
    const compiled = compileOpenNextConfigNode(join(root, 'apps/client/open-next.config.ts'), dir, []);
    const route = join(dir, 'route.mjs');
    buildSync({
      entryPoints: [join(root, 'apps/client/server/requestBudget/requestBudget.mjs')],
      outfile: route,
      bundle: true,
      format: 'esm',
      platform: 'node',
      target: 'node24',
    });
    const { default: config } = await import(pathToFileURL(compiled));
    const { getRemainingRequestTimeMs } = await import(pathToFileURL(route));
    const wrapper = await config.default.override.wrapper();
    assert.equal(wrapper.name, 'aws-lambda');
    assert.equal(wrapper.supportStreaming, false);
    assert.equal(
      JSON.parse(
        readFileSync(
          join(appRequire.resolve('@opennextjs/aws/build/compileConfig.js'), '../../../package.json'),
          'utf8'
        )
      ).version,
      '4.2.2'
    );
    let current;
    let reads = 0;
    const seen = [];
    const converter = {
      convertFrom: async event => {
        seen.push(getRemainingRequestTimeMs());
        await new Promise(r => setTimeout(r, 12));
        return event;
      },
      convertTo: async response => response,
    };
    const handler = await wrapper.wrapper(async (event, options) => {
      current = getRemainingRequestTimeMs();
      assert.ok(options.streamCreator);
      return { id: event.id, budget: current };
    }, converter);
    const value = await handler(
      { id: 1, headers: { 'x-request-deadline': '9999999999999' } },
      {
        getRemainingTimeInMillis() {
          reads++;
          return 1000;
        },
      }
    );
    assert.equal(value.id, 1);
    assert.equal(reads, 1);
    assert.ok(value.budget > 0 && value.budget < seen[0]);
    assert.equal(getRemainingRequestTimeMs(), undefined);
    assert.equal((await handler({ id: 2, headers: { 'x-request-deadline': '9999999999999' } }, {})).budget, undefined);
    const err = new Error('original');
    const failed = await wrapper.wrapper(async () => {
      throw err;
    }, converter);
    await assert.rejects(failed({ id: 3 }, { getRemainingTimeInMillis: () => 1000 }), e => e === err);
    assert.equal(getRemainingRequestTimeMs(), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
