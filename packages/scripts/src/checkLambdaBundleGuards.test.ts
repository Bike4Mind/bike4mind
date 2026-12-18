import { describe, it, expect } from 'vitest';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

/**
 * Pins the three things that keep the Next server Lambda under its unzipped size cap.
 *
 * None of them can be protected by an ordinary unit test. The tracing regression that started
 * this produced byte-identical runtime behaviour - every existing test passed on the swept
 * build and on the fixed one - and the only difference was in `next build`'s traced file set,
 * which no unit test can see. So each invariant is pinned at its declaration site instead:
 * a revert has to edit one of these literals, and editing it fails here.
 *
 * Text-matched rather than executed, deliberately. Executing the real thing means a full
 * `next build`, which does not belong in a unit shard; the shapes below are what the build
 * reads, so pinning them is the same assertion at a thousandth of the cost.
 */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (rel: string) => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');

/** Comments here explain the banned shapes by name, so the ban has to be read against code only. */
const codeOnly = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

describe('spoolRequestToFile keeps its temp path opaque to the file tracer', () => {
  /**
   * Measured, not theorised: with the join() here the build traced all of apps/client into the
   * bundle, and with the interpolation it does not. The mechanism is the inferred part - the
   * tracer looks unable to fold a join() chained onto a value known only at runtime (mkdtemp's
   * return) and appears to fall back to globbing the containing directory - and a standalone
   * nodeFileTrace over the same shape did not reproduce it, so treat the shape as the trigger
   * and the explanation as provisional.
   *
   * Scoped to this one module on purpose. The broad shape - any join() the tracer cannot fold -
   * matches roughly twenty other sites in traced server code that demonstrably do not sweep, so
   * a repo-wide ban would be noise. This is the site where the difference was measured.
   */
  const source = read('apps/client/server/utils/spoolRequestToFile.ts');

  it('builds the spooled path by interpolation, not by joining onto the mkdtemp result', () => {
    expect(source).toMatch(/const dir = await mkdtemp\(/);
    expect(source, 'the spooled path must be a template literal off the mkdtemp result').toMatch(
      /const path = `\$\{dir\}\//
    );
  });

  it('calls no path-building helper the tracer would have to fold', () => {
    const code = codeOnly(source);
    expect(code, 'this module must build no path at all, so the tracer never has a call to fold').not.toMatch(
      /\bjoin\s*\(/
    );
    expect(
      code,
      'the ban is scoped to this one small file, so a Promise resolve() here is a finding too, not a false positive'
    ).not.toMatch(/\bresolve\s*\(/);
  });

  it('still sanitises the caller-supplied filename', () => {
    expect(source).toMatch(/basename\(options\.filename/);
  });
});

describe('the container build asserts its output after pruning it', () => {
  it('prunes compiled test routes and only then checks what it is about to copy', () => {
    const dockerfile = read('Dockerfile');
    const pruneAt = dockerfile.indexOf('pruneTestRoutes.mjs');
    const guardAt = dockerfile.indexOf('check-standalone-tree.mjs');
    expect(pruneAt, 'Dockerfile must still prune compiled test routes').toBeGreaterThan(-1);
    expect(guardAt, 'Dockerfile must check the standalone tree').toBeGreaterThan(-1);
    expect(guardAt, 'the tree check has to run after the prune to describe what ships').toBeGreaterThan(pruneAt);
  });
});

/**
 * The Dockerfile pin above covers the container path only. The hosted path has no Dockerfile step
 * at all - OpenNext invokes the package's own `build` script, so `postbuild` is the only hook that
 * fires on both paths without OpenNext config of its own. Pinned here because nothing else would
 * fail if this line were dropped: the hosted build would still succeed, just ship the compiled
 * test routes this issue is about (bike4mind#2577).
 */
describe('the hosted build prunes test routes via postbuild', () => {
  it('declares a postbuild script that runs the pruner against the standalone output', () => {
    const pkg = JSON.parse(read('apps/client/package.json')) as { scripts: Record<string, string> };
    expect(pkg.scripts.postbuild, 'apps/client must declare a postbuild script').toBeDefined();
    expect(pkg.scripts.postbuild).toContain('pruneTestRoutes.mjs');
    expect(pkg.scripts.postbuild, 'a plain next build writes no .next/standalone; postbuild must no-op then').toContain(
      '--if-standalone'
    );
  });

  it('prunes never-loaded packages from the server traces OpenNext packages from', () => {
    const pkg = JSON.parse(read('apps/client/package.json')) as { scripts: Record<string, string> };
    expect(pkg.scripts.postbuild).toContain('pruneServerTrace.mjs --if-standalone .next');
  });

  it('points the trace prune at the same standalone tree the route prune edits', () => {
    const pkg = JSON.parse(read('apps/client/package.json')) as { scripts: Record<string, string> };
    const standaloneNext = '.next/standalone/apps/client/.next';
    expect(pkg.scripts.postbuild).toContain(`pruneTestRoutes.mjs --if-standalone ${standaloneNext} `);
    expect(pkg.scripts.postbuild).toContain(`--standalone-next=${standaloneNext}`);
  });

  it('deletes the test routes before the trace prune picks which trace keeps a shared file', () => {
    // The trace prune lets any route still in the standalone tree keep a file. Run first, it could
    // leave a file only in a test route's trace, which OpenNext never reads once that route is gone.
    const { postbuild } = (JSON.parse(read('apps/client/package.json')) as { scripts: Record<string, string> }).scripts;
    const routePrune = postbuild.indexOf('pruneTestRoutes.mjs');
    expect(routePrune).toBeGreaterThan(-1);
    expect(routePrune).toBeLessThan(postbuild.indexOf('pruneServerTrace.mjs'));
  });

  it('collapses identical server chunks between the route prune and the trace prune', () => {
    // After the route prune, so no deleted test route keeps a copy alive; before the trace prune,
    // so it keys every chunk by the name that ships.
    const { postbuild } = (JSON.parse(read('apps/client/package.json')) as { scripts: Record<string, string> }).scripts;
    const dedupe = postbuild.indexOf(
      'dedupeServerChunks.mjs --if-standalone --standalone-next=.next/standalone/apps/client/.next .next'
    );
    expect(dedupe).toBeGreaterThan(postbuild.indexOf('pruneTestRoutes.mjs'));
    expect(dedupe).toBeLessThan(postbuild.indexOf('pruneServerTrace.mjs'));
  });

  it('enables pre/post lifecycle scripts, or postbuild above never fires', () => {
    const npmrc = read('.npmrc');
    expect(npmrc).toMatch(/^enable-pre-post-scripts=true$/m);
  });
});

/**
 * The excludes themselves are dormant - Next applies them in collect-build-traces, which it
 * skips under Turbopack - so what is worth pinning is the carve-out, not the effect. Someone
 * trimming the bundle later will reach for public/** first, and it is the one directory here
 * that is read at request time.
 */
describe('outputFileTracingExcludes floor', () => {
  const config = read('apps/client/next.config.mjs');

  it('declares the Playwright suite and unit tests as excludable', () => {
    expect(config).toMatch(/outputFileTracingExcludes/);
    expect(config).toMatch(/'e2e\/\*\*'/);
    expect(config).toMatch(/'\*\*\/\*\.test\.ts\?\(x\)'/);
  });

  it('does not exclude public/**, which the help retrieval path reads at request time', () => {
    // server/help/retrieval.ts resolves public/help-content per request, so excluding public/**
    // would trade a smaller bundle for a runtime ENOENT.
    const excludes = /outputFileTracingExcludes:\s*\{[\s\S]*?\n {2}\},/.exec(config);
    expect(excludes, 'outputFileTracingExcludes block not found').not.toBeNull();
    expect(excludes![0]).not.toContain('public');
    // The literal moved to its definition: retrieval.ts now imports PUBLIC_HELP_CONTENT_DIR and
    // interpolates it, deliberately, so that no root reaches a path.* call the tracer would try
    // to fold. Assert the constant's value where it is declared plus the import at the read site,
    // which is the same invariant this always meant - that something still reads that directory
    // at request time - without pinning a literal that is now in the wrong file.
    expect(read('packages/scripts/help/utils.ts')).toContain("PUBLIC_HELP_CONTENT_DIR = 'public/help-content'");
    expect(read('apps/client/server/help/retrieval.ts')).toContain('PUBLIC_HELP_CONTENT_DIR');
  });
});

/**
 * @serwist/turbopack's service-worker route is compiled into the Next server function, and
 * upstream references native `esbuild` with a static `import('esbuild')` in a branch that only
 * runs on Windows. That one specifier put @esbuild/<platform>'s 10.9 MB binary into the
 * deployment package on every platform. Measured: neither an outputFileTracingExcludes glob nor
 * a Turbopack resolveAlias removes it, because an external declaration tells the packager to
 * ship the module whole. patches/@serwist__turbopack@9.5.3.patch deletes the branch instead.
 *
 * Asserted against the INSTALLED package rather than the patch file: that is the artifact the
 * build reads, so this fails whether the patch is dropped, regenerated without the deletion, or
 * outgrown by a version bump - all three restore the 10.9 MB silently otherwise.
 */
describe('the serwist route keeps native esbuild out of the server function', () => {
  const requireFromClient = createRequire(path.join(REPO_ROOT, 'apps/client/package.json'));

  it('ships a @serwist/turbopack whose only esbuild import is the wasm one', () => {
    const installed = fs.readFileSync(requireFromClient.resolve('@serwist/turbopack'), 'utf8');
    expect(installed, 'the wasm branch must still be the one that builds the worker').toContain(
      "import('esbuild-wasm')"
    );
    expect(
      codeOnly(installed),
      'a static import of native esbuild here re-adds @esbuild/<platform> to the Lambda'
    ).not.toMatch(/import\(\s*'esbuild'\s*\)/);
  });

  it('registers the patch that removes the branch', () => {
    expect(read('pnpm-workspace.yaml')).toContain(
      '"@serwist/turbopack@9.5.3": "patches/@serwist__turbopack@9.5.3.patch"'
    );
  });

  it('does not declare native esbuild external, which is what made the packager ship it', () => {
    const config = read('apps/client/next.config.mjs');
    const externals = /serverExternalPackages:\s*\[[\s\S]*?\n {2}\],/.exec(config);
    expect(externals, 'serverExternalPackages block not found').not.toBeNull();
    expect(codeOnly(externals![0])).toContain("'esbuild-wasm'");
    expect(codeOnly(externals![0])).not.toMatch(/'esbuild'/);
  });
});
