const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Buffer } = require('node:buffer');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const beforePack = require('./before-pack.cjs');
const { RuntimeMissingError, packHostArtifact, requireVersion, runCli } = require('./host-artifact.cjs');

function fakeBuild() {
  const root = mkdtempSync(join(tmpdir(), 'b4m-host-artifact-'));
  const source = join(root, 'host');
  mkdirSync(join(source, 'wasm'), { recursive: true });
  writeFileSync(join(source, 'b4m-host.cjs'), 'console.log("host");\n');
  writeFileSync(join(source, 'b4m-host.cjs.map'), '{}');
  writeFileSync(join(source, 'chunk-a1.cjs'), 'module.exports = 1;\n');
  writeFileSync(join(source, 'wasm', 'parser.wasm'), Buffer.from([0, 97, 115, 109]));
  return { root, source, out: join(root, 'artifact') };
}

test('packs the build, without source maps, under the version it is given', () => {
  const { root, source, out } = fakeBuild();
  try {
    const manifest = packHostArtifact({ sourceDir: source, version: '1.4.2-local.abc123', outDir: out });
    assert.equal(manifest.version, '1.4.2-local.abc123');
    assert.deepEqual(
      manifest.files.map(file => file.path),
      ['b4m-host.cjs', 'chunk-a1.cjs', 'wasm/parser.wasm']
    );
    const tarball = readFileSync(join(out, manifest.tarball.file));
    assert.equal(manifest.tarball.size, tarball.length);
    assert.equal(manifest.tarball.sha256, createHash('sha256').update(tarball).digest('hex'));
    assert.deepEqual(JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8')), manifest);

    const extracted = join(root, 'extracted');
    mkdirSync(extracted);
    execFileSync('tar', ['-xzf', join(out, manifest.tarball.file), '-C', extracted]);
    assert.equal(readFileSync(join(extracted, 'b4m-host.cjs'), 'utf8'), 'console.log("host");\n');
    assert.deepEqual([...readFileSync(join(extracted, 'wasm', 'parser.wasm'))], [0, 97, 115, 109]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('one input always packs to the same bytes', () => {
  const { root, source, out } = fakeBuild();
  try {
    const first = packHostArtifact({ sourceDir: source, version: '1.0.0', outDir: out });
    const second = packHostArtifact({ sourceDir: source, version: '1.0.0', outDir: out });
    assert.equal(first.tarball.sha256, second.tarball.sha256);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('refuses a build without the entry and a version that is not one', () => {
  const { root, source, out } = fakeBuild();
  try {
    rmSync(join(source, 'b4m-host.cjs'));
    assert.throws(() => packHostArtifact({ sourceDir: source, version: '1.0.0', outDir: out }), /no b4m-host\.cjs/);
    for (const version of ['', '1.0', "1.0.0'; rm -rf /", '1.0.0-', `1.0.0-${'a'.repeat(64)}`]) {
      assert.throws(() => requireVersion(version), /Not a host version/);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const NODE = {
  version: '24.22.3',
  platform: 'win32-arm64',
  archiveSha256: 'a'.repeat(64),
  binarySha256: 'b'.repeat(64),
};

test('the manifest round-trips the Node runtime entry, and leaves it out without one', () => {
  const { root, source, out } = fakeBuild();
  try {
    const withNode = packHostArtifact({ sourceDir: source, version: '1.0.0', outDir: out, node: NODE });
    const written = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'));
    assert.deepEqual(written, withNode);
    assert.deepEqual(written.node, NODE);

    const withoutNode = packHostArtifact({ sourceDir: source, version: '1.0.0', outDir: out });
    assert.equal('node' in JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8')), false);
    // The runtime entry is the only difference: the tarball itself is unchanged.
    assert.deepEqual(withoutNode.tarball, withNode.tarball);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('refuses a Node runtime entry that is not one', () => {
  const { root, source, out } = fakeBuild();
  try {
    for (const node of [
      null,
      {},
      { ...NODE, archiveSha256: 'xyz' },
      { ...NODE, binarySha256: undefined },
      { ...NODE, version: 'v24.22.3' },
      { ...NODE, platform: '../x' },
    ]) {
      assert.throws(
        () => packHostArtifact({ sourceDir: source, version: '1.0.0', outDir: out, node }),
        /Not a Node runtime entry/
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('beforePack prepares the runtime, then builds the host with the version being packaged and that runtime', async () => {
  const calls = [];
  const context = { electronPlatformName: 'win32', packager: { appInfo: { version: '0.3.1' } } };
  await beforePack(context, {
    prepare: async received => {
      calls.push(['prepare', received]);
      return NODE;
    },
    build: (version, options) => {
      calls.push(['build', version, options]);
      return { version, tarball: { size: 1 } };
    },
  });
  assert.deepEqual(calls, [
    ['prepare', context],
    ['build', '0.3.1', { node: NODE }],
  ]);
});

test('beforePack fails, and builds nothing, when the runtime cannot be prepared', async () => {
  let built = false;
  await assert.rejects(
    beforePack(
      { packager: { appInfo: { version: '0.3.1' } } },
      {
        prepare: async () => {
          throw new Error('No Node runtime is pinned for darwin-x64');
        },
        build: () => {
          built = true;
        },
      }
    ),
    /No Node runtime is pinned/
  );
  assert.equal(built, false);
});

test('build without --node-runtime builds exactly as before, and never prepares a runtime', async () => {
  const calls = [];
  const manifest = await runCli(['build', '--version', '1.2.3'], {
    build: (...args) => {
      calls.push(args);
      return { version: '1.2.3' };
    },
    prepare: async () => assert.fail('prepared a runtime'),
  });
  assert.deepEqual(calls, [['1.2.3']]);
  assert.deepEqual(manifest, { version: '1.2.3' });
});

test('build --node-runtime prepares the runtime first and names it in the manifest', async () => {
  const calls = [];
  await runCli(['build', '--version', '1.2.3', '--node-runtime'], {
    build: (...args) => calls.push(args),
    prepare: async () => NODE,
  });
  assert.deepEqual(calls, [['1.2.3', { node: NODE }]]);
});

test('build --node-runtime with no runtime builds nothing and names the command to run', async () => {
  let built = false;
  await assert.rejects(
    runCli(['build', '--version', '1.2.3', '--node-runtime'], {
      build: () => {
        built = true;
      },
      prepare: async () => {
        throw new Error('fetch failed');
      },
    }),
    error =>
      error instanceof RuntimeMissingError &&
      /fetch failed/.test(error.message) &&
      error.message.includes('node scripts/host-artifact.cjs build --version 1.2.3 --node-runtime')
  );
  assert.equal(built, false);
});

test('build refuses arguments it does not know', async () => {
  for (const argv of [[], ['build'], ['build', '--version'], ['build', '--version', '1.2.3', '--other']]) {
    await assert.rejects(runCli(argv, { build: () => assert.fail('built') }), /Usage: host-artifact.cjs build/);
  }
});
