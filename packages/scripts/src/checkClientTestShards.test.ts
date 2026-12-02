import { describe, it, expect } from 'vitest';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Guard on how CI splits its largest suites across runners: the apps/client unit suite, the
 * apps/client integration lane, and the packages/database unit suite (with common alongside).
 *
 * The client unit suite is over a thousand files and was the whole workflow's critical path, so it
 * runs as N legs of the `test-shards` matrix, each passing vitest's `--shard=i/N`. vitest slices a
 * hash-sorted list of resolved file paths, so for a COMPLETE set of legs the partition tiles the
 * file set exactly. The danger is the set not being complete: drop `--shard=3/3` and roughly a third of
 * the suite stops running, with every remaining leg green and no count anywhere to contradict
 * it. Duplicate a leg and those files run twice while another third never runs at all.
 *
 * Nothing else can catch that. The per-leg duration report would barely move, and the "Run
 * Tests" fan-in gate only checks that the legs it was given passed - not that they covered
 * everything. So the invariant gets pinned here: the indices present must be exactly 1..N with
 * no gaps and no repeats.
 *
 * Text-matched rather than YAML-parsed on purpose - the repo has no YAML parser dependency, and
 * a regex over the literal `--shard=i/N` strings is precisely the assertion wanted.
 */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const CI_WORKFLOW = path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml');

type ShardLeg = { index: number; count: number; lane: string; suite: string };

/**
 * Every shard leg, in file order. A matrix `args:` value shards the block's `filter` in the lane of
 * its `script` (the unit `test` lane when unset); an `integration-args:` value shards its
 * `integration-filter` in `test:integration`. Each leg is tagged with that lane and filter (its
 * `suite`), since legs only tile a suite between them when they all run the same lane over the
 * same packages.
 *
 * Block-scoped on purpose. The same package can run in more than one lane - the unit `test` lane
 * and the `test:integration` lane - so a leg's shard args only promise anything about the lane they
 * belong to in the SAME block. Grouping legs globally would let a lane that had lost a leg pass as
 * long as the other lane still covered 1..N.
 *
 * A block runs from one `- name:` to the next. The keys are anchored inside it rather than
 * matched anywhere in the file, because the workflow's own comments quote the flag while explaining
 * it - a looser regex counted that prose as a leg on this guard's first run.
 */
function readShardLegs(contents: string): ShardLeg[] {
  const blocks = contents.split(/^\s*- name:/m).slice(1);
  const legs: ShardLeg[] = [];

  for (const block of blocks) {
    const script = /^\s*script:\s*'([^']+)'\s*$/m.exec(block);
    const lanes = [
      { key: 'args', lane: script ? script[1] : 'test', suite: readShardFilters(block)[0] ?? '' },
      {
        key: 'integration-args',
        lane: 'test:integration',
        suite: readShardFilters(block, 'integration-filter')[0] ?? '',
      },
    ];
    for (const { key, lane, suite } of lanes) {
      const args = new RegExp(`^\\s*${key}:\\s*'--shard=(\\d+)/(\\d+)'\\s*$`, 'm').exec(block);
      if (args) legs.push({ index: Number(args[1]), count: Number(args[2]), lane, suite });
    }
  }

  return legs;
}

/** One `- name:` step of the workflow, up to the next step. Empty when there is no such step. */
function readStep(contents: string, name: string): string {
  const start = contents.indexOf(`- name: ${name}`);
  if (start === -1) return '';
  const end = contents.indexOf('\n      - name:', start + 1);
  return contents.slice(start, end === -1 ? undefined : end);
}

/**
 * Every leg's matrix `filter:` value (or `key:`), in file order, as YAML hands it to the runner - so
 * the outer quote pair, which belongs to the YAML parser, is stripped here too.
 *
 * The step passes this value to pnpm by splitting it on whitespace into argv. Nothing in that
 * path processes quotes, so a quote character left INSIDE the value is a character in the
 * argument pnpm receives: it looks for a package literally named `'!@bike4mind/client'`, finds
 * none, prints "No projects matched the filters" and exits 0. Zero tests run and the leg is
 * green, which is why the assertion below pins bare tokens.
 */
function readShardFilters(
  contents: string,
  key: 'filter' | 'integration-filter' | 'args' | 'integration-args' = 'filter'
): string[] {
  return [...contents.matchAll(new RegExp(`^\\s*${key}:\\s*(\\S.*?)\\s*$`, 'gm'))].map(match => {
    const raw = match[1];
    const unquoted = /^'(.*)'$/.exec(raw) ?? /^"(.*)"$/.exec(raw);
    return unquoted ? unquoted[1] : raw;
  });
}

/**
 * Every lane a matrix block runs: its `filter:` under its `script:` (the unit `test` lane when
 * unset), plus its `integration-filter:` under `test:integration`, which the workflow's "Run
 * integration lane" step runs on the same runner. `shard` is that lane's `args:` or
 * `integration-args:` value, empty when the lane is not sharded. Same block split and quote
 * handling as the readers above; a block with no `filter:` is not a test leg and is skipped.
 */
function readLegBlocks(contents: string): Array<{ name: string; filter: string; script: string; shard: string }> {
  return contents
    .split(/^\s*- name:/m)
    .slice(1)
    .flatMap(block => {
      const [filter] = readShardFilters(block);
      if (filter === undefined) return [];
      const name = block.split('\n')[0].trim();
      const script = /^\s*script:\s*'([^']+)'\s*$/m.exec(block);
      const lanes = [
        { name, filter, script: script ? script[1] : 'test', shard: readShardFilters(block, 'args')[0] ?? '' },
      ];
      for (const integrationFilter of readShardFilters(block, 'integration-filter')) {
        const shard = readShardFilters(block, 'integration-args')[0] ?? '';
        lanes.push({ name, filter: integrationFilter, script: 'test:integration', shard });
      }
      return lanes;
    });
}

function filterPackages(filter: string): string[] {
  const tokens = filter.split(/\s+/);
  return tokens.filter((_, i) => i % 2 === 1);
}

/**
 * What runs `pkg` in `lane`: each unsharded leg naming it, plus each shard set (same lane, same
 * filter) naming it. Two owners run it twice and none drops it; that each set is complete is
 * asserted separately.
 */
function laneOwners(contents: string, lane: string, pkg: string): string[] {
  const legs = readLegBlocks(contents).filter(leg => leg.script === lane && filterPackages(leg.filter).includes(pkg));
  const shardSets = new Set(legs.filter(leg => leg.shard).map(leg => `${leg.script}: ${leg.filter}`));
  return [...legs.filter(leg => !leg.shard).map(leg => leg.name), ...shardSets];
}

describe.each([
  { pkgName: '@bike4mind/client', dir: ['apps', 'client'] },
  { pkgName: '@bike4mind/workers', dir: ['apps', 'workers'] },
  { pkgName: '@bike4mind/server-utils', dir: ['packages', 'server-utils'] },
])('$pkgName integration leg in ci.yml', ({ pkgName, dir }) => {
  // Each package's real-Mongo suites run only in its `test:integration` lane (a leg's
  // `integration-filter`, or a set of `integration-args` shard legs); its unit lane runs elsewhere.
  // Dropping the package from that lane would leave CI green with those suites never running.
  it('is run by exactly one `test:integration` leg or shard set', () => {
    expect(laneOwners(fs.readFileSync(CI_WORKFLOW, 'utf8'), 'test:integration', pkgName)).toHaveLength(1);
  });

  it('points at a script the package actually defines', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, ...dir, 'package.json'), 'utf8'));
    expect(pkg.scripts?.['test:integration'], `${pkgName} has no test:integration script`).toBeDefined();
  });
});

describe('test-shard sets in ci.yml', () => {
  const contents = fs.readFileSync(CI_WORKFLOW, 'utf8');
  const sets = new Map<string, ShardLeg[]>();
  for (const leg of readShardLegs(contents)) {
    const key = `${leg.lane}: ${leg.suite}`;
    sets.set(key, [...(sets.get(key) ?? []), leg]);
  }

  it('shards exactly the expected suites', () => {
    // Each set is asserted complete below, so a set that vanished entirely - or a filter edit on
    // one leg that split a set in two - has to be caught here. Otherwise it just shrinks the set of
    // things checked, the same silent-drop shape this whole file exists to prevent.
    expect([...sets.keys()].sort()).toEqual([
      'test: --filter @bike4mind/client',
      'test: --filter @bike4mind/common --filter @bike4mind/database',
      'test: --filter @bike4mind/desktop',
      'test: --filter @bike4mind/server-utils',
      'test: --filter @bike4mind/services-core',
      'test:integration: --filter @bike4mind/client',
      'test:integration: --filter @bike4mind/server-utils',
    ]);
  });

  it('declares at least two legs per set (otherwise the flag is pointless overhead)', () => {
    for (const [set, setLegs] of sets) {
      expect(setLegs.length, `${set} legs`).toBeGreaterThanOrEqual(2);
    }
  });

  it('agrees on a single leg count per set', () => {
    for (const [set, setLegs] of sets) {
      expect([...new Set(setLegs.map(leg => leg.count))], `${set} leg counts`).toHaveLength(1);
    }
  });

  it('covers every index exactly once per set, with no gaps and no duplicates', () => {
    for (const [set, setLegs] of sets) {
      // Explicit rather than letting `setLegs[0]` throw a bare TypeError: deleting every leg of
      // one set is a plausible edit, and "no shard legs declared" is the message that explains it.
      expect(setLegs, `no --shard legs declared for ${set}`).not.toHaveLength(0);
      const { count } = setLegs[0];
      const indices = setLegs.map(leg => leg.index).sort((a, b) => a - b);
      // The count in `i/N` IS the promise about how many legs that set has, so it has to match
      // how many are actually declared - `--shard=1/3` and `--shard=2/3` alone is a missing third.
      expect(setLegs, `${set} leg count matches its i/N`).toHaveLength(count);
      expect(indices, `${set} indices`).toEqual(Array.from({ length: count }, (_, i) => i + 1));
    }
  });

  // `pnpm ... test -- --shard=1/3` forwards the literal `--` to vitest, which then reads the
  // rest as positional path filters: the shard is ignored and the leg runs the WHOLE suite, at
  // 3x the total cost, without erroring. Measured, not hypothetical.
  //
  // The leg runs turbo, which needs its own `--` to tell its flags from the script's, and then
  // runs `pnpm run test --shard=1/3` with no separator (checked against turbo 2.10). So the one
  // allowed `--` is turbo's, directly before the args array, and no pnpm script call carries one.
  //
  // The matrix value no longer reaches the command by `${{ }}` interpolation; it goes through
  // an `env:` entry and a bash array. So walk that chain rather than assuming any link in it:
  // matrix.shard.args -> SHARD_ARGS -> the array the step splits it into -> the turbo argv. A
  // guard that only matched a fixed name would pass vacuously the next time the shape moves,
  // which is exactly how this assertion went stale before. Both test steps walk the same chain,
  // the integration lane from `integration-args`, so each step is checked on its own.
  it.each([
    ['args', 'Run Tests ('],
    ['integration-args', 'Run integration lane ('],
  ])('appends matrix.shard.%s through turbo, with no pnpm `--` separator', (key, step) => {
    const body = readStep(contents, step);
    expect(body, `step ${step} not found`).not.toBe('');
    expect(body, `SHARD_ARGS should carry matrix.shard.${key} into the step`).toMatch(
      new RegExp(`^\\s*SHARD_ARGS:\\s*\\$\\{\\{\\s*matrix\\.shard\\.${key}\\s*\\}\\}\\s*$`, 'm')
    );
    const binding = /read\s+-ra\s+(\w+)\s*<<<\s*"\$SHARD_ARGS"/.exec(body);
    expect(binding, 'the step should split SHARD_ARGS into an argv array').not.toBeNull();
    const argsArray = binding![1];
    const turboLines = body.split('\n').filter(line => /^\s*pnpm exec turbo run\s/.test(line));
    expect(turboLines, 'one turbo test command per step').toHaveLength(1);
    const [runLine] = turboLines;
    expect(runLine.match(/\s--\s/g), "exactly one `--`, turbo's own").toHaveLength(1);
    expect(runLine, `the sharded test command should pass ${argsArray} to turbo`).toContain(
      ` -- "\${${argsArray}[@]}"`
    );
    const pnpmScriptCalls = body
      .split('\n')
      .filter(line => /^\s*pnpm (--recursive|--filter|run)\b.*"\$SHARD_SCRIPT"/.test(line));
    for (const line of pnpmScriptCalls) expect(line).not.toMatch(/\s--\s/);
  });

  // The other half of the same env hop. Word splitting is what turns one env var back into
  // several arguments, and it does not strip quotes - so a quoted token here silently matches
  // no package rather than erroring. Pin bare `--filter <pattern>` pairs.
  it('declares every leg filter as bare `--filter <pattern>` pairs', () => {
    const filters = [...readShardFilters(contents), ...readShardFilters(contents, 'integration-filter')];
    expect(filters, 'no shard filters declared in ci.yml').not.toHaveLength(0);
    for (const filter of filters) {
      expect(filter, `quote character inside a shard filter: ${filter}`).not.toMatch(/['"]/);
      const tokens = filter.split(/\s+/);
      expect(tokens.length % 2, `unpaired --filter in: ${filter}`).toBe(0);
      for (let i = 0; i < tokens.length; i += 2) {
        expect(tokens[i], `expected --filter at token ${i} of: ${filter}`).toBe('--filter');
        // `!` prefix is pnpm's exclusion form; the catch-all leg is built entirely from those.
        expect(tokens[i + 1], `not a workspace package pattern: ${tokens[i + 1]}`).toMatch(
          /^!?@bike4mind\/[a-z0-9-]+$/
        );
      }
    }
  });
});

describe('ci.yml unit-lane buckets', () => {
  const contents = fs.readFileSync(CI_WORKFLOW, 'utf8');
  const unitLanes = readLegBlocks(contents).filter(leg => leg.script === 'test');
  const misc = unitLanes.find(leg => leg.name === 'misc');

  // A shard leg runs its slice of every package in its filter, so a package must sit in one
  // unsharded leg or in every leg of one shard set, never both and never two of either.
  it('runs every named package in exactly one leg or one shard set', () => {
    const named = new Set(unitLanes.filter(leg => leg !== misc).flatMap(leg => filterPackages(leg.filter)));
    expect(named.size, 'no unit buckets declared').toBeGreaterThan(0);
    for (const pkg of named) expect(laneOwners(contents, 'test', pkg), pkg).toHaveLength(1);
  });

  // misc is the negation catch-all. A package named by another unit bucket but not excluded from
  // misc runs twice; one excluded from misc but named nowhere never runs at all.
  it('excludes from misc exactly the packages the other unit buckets name', () => {
    expect(misc, 'no misc leg declared').toBeDefined();
    const excluded = filterPackages(misc!.filter).map(pattern => {
      expect(pattern, `misc filter is not an exclusion: ${pattern}`).toMatch(/^!/);
      return pattern.slice(1);
    });
    const named = unitLanes.filter(leg => leg !== misc).flatMap(leg => filterPackages(leg.filter));
    expect([...new Set(excluded)].sort()).toEqual([...new Set(named)].sort());
    expect(excluded, 'misc excludes a package twice').toHaveLength(new Set(excluded).size);
  });
});

describe('ci.yml workers DST verification step', () => {
  // Keyed on a leg name, so moving the workers integration lane without it skips the step on every run.
  it('is keyed on the leg that runs the apps/workers integration lane', () => {
    const contents = fs.readFileSync(CI_WORKFLOW, 'utf8');
    const step = readStep(contents, 'Verify telemetry retention and worker scheduling across DST');
    const leg = /matrix\.shard\.name == '([^']+)'/.exec(step);
    expect(leg, 'DST step is not keyed on a leg name').not.toBeNull();
    expect(laneOwners(contents, 'test:integration', '@bike4mind/workers')).toEqual([leg![1]]);
  });
});

describe('ci.yml typecheck leg', () => {
  // The workspace typecheck runs inside the test-shards job, on whichever leg sets the flag. None
  // and the typecheck silently stops gating; two and it runs twice for nothing.
  it('is carried by exactly one matrix leg', () => {
    const flags = [...fs.readFileSync(CI_WORKFLOW, 'utf8').matchAll(/^\s*typecheck:\s*'true'\s*$/gm)];
    expect(flags).toHaveLength(1);
  });
});

describe('readShardLegs', () => {
  const leg = (index: number, count: number, lane = 'test', suite = '') => ({ index, count, lane, suite });
  const unitLeg = (index: number, count: number) =>
    [`          - name: client ${index}/${count}`, `            args: '--shard=${index}/${count}'`].join('\n');
  const integrationLeg = (index: number, count: number) =>
    [
      `          - name: client-integration ${index}/${count}`,
      "            script: 'test:integration'",
      `            args: '--shard=${index}/${count}'`,
    ].join('\n');
  const integrationArgsLeg = (index: number, count: number, filter = '--filter @bike4mind/db-core') =>
    [
      `          - name: client-integration ${index}/${count}`,
      `            filter: '${filter}'`,
      "            integration-filter: '--filter @bike4mind/client'",
      `            integration-args: '--shard=${index}/${count}'`,
    ].join('\n');

  it("reads each leg's lane from its own matrix block", () => {
    const legs = readShardLegs([unitLeg(1, 3), integrationLeg(1, 3)].join('\n'));
    expect(legs).toEqual([leg(1, 3), leg(1, 3, 'test:integration')]);
  });

  it("reads `integration-args` as a shard of the block's integration-filter, not of its unit filter", () => {
    const legs = readShardLegs(
      [integrationArgsLeg(1, 2), integrationArgsLeg(2, 2, '--filter @bike4mind/core')].join('\n')
    );
    // Different unit filters, one integration suite: the two legs form one complete set.
    expect(legs).toEqual([
      leg(1, 2, 'test:integration', '--filter @bike4mind/client'),
      leg(2, 2, 'test:integration', '--filter @bike4mind/client'),
    ]);
  });

  it('tags each leg with its filter, so legs over different packages never pool into one set', () => {
    const legs = readShardLegs(
      [
        "          - name: data 1/2\n            filter: '--filter @bike4mind/common --filter @bike4mind/database'\n            args: '--shard=1/2'",
        "          - name: data 2/2\n            filter: '--filter @bike4mind/database'\n            args: '--shard=2/2'",
      ].join('\n')
    );
    // 2/2 lost common: common's second half would never run, and the suites below disagree.
    expect(new Set(legs.map(candidate => candidate.suite)).size).toBe(2);
  });

  it('keeps `script` scoped to its own block', () => {
    // The integration lane's `script` must not leak onto the unit leg that follows it.
    const legs = readShardLegs([integrationLeg(1, 3), unitLeg(1, 3)].join('\n'));
    expect(legs).toEqual([leg(1, 3, 'test:integration'), leg(1, 3)]);
  });

  it('attributes legs per lane, so a lane missing an index cannot hide behind a complete one', () => {
    const legs = readShardLegs(
      [
        unitLeg(1, 3),
        unitLeg(2, 3),
        unitLeg(3, 3),
        integrationLeg(1, 3),
        // integration 2/3 is dropped: the unit lane stays complete and must not mask it.
        integrationLeg(3, 3),
      ].join('\n')
    );
    const integration = legs
      .filter(candidate => candidate.lane === 'test:integration')
      .map(candidate => candidate.index)
      .sort((a, b) => a - b);
    expect(integration).toEqual([1, 3]);
    expect(integration).not.toEqual([1, 2, 3]);
  });

  it('rejects a set with a missing index', () => {
    const legs = readShardLegs([unitLeg(1, 3), unitLeg(2, 3)].join('\n'));
    expect(legs).toHaveLength(2);
    expect(legs[0].count).toBe(3);
    // 2 declared against a promised 3 is the silent-drop shape this guard exists to fail on.
    expect(legs).not.toHaveLength(legs[0].count);
  });

  it('spots a duplicated index', () => {
    const legs = readShardLegs([unitLeg(1, 3), unitLeg(2, 3), unitLeg(2, 3)].join('\n'));
    const indices = legs.map(candidate => candidate.index);
    expect(new Set(indices).size).not.toBe(indices.length);
  });

  it('spots legs disagreeing on the total', () => {
    const legs = readShardLegs([unitLeg(1, 3), unitLeg(2, 2)].join('\n'));
    expect([...new Set(legs.map(candidate => candidate.count))]).toHaveLength(2);
  });

  it('finds nothing when no legs are declared', () => {
    expect(readShardLegs('name: client\nfilter: --filter @bike4mind/client\n')).toEqual([]);
  });

  // The regression that produced this guard's own first red run: a comment quoting the flag is
  // prose, not a declared leg, and must not be counted as one.
  it('ignores the flag quoted inside a comment', () => {
    const legs = readShardLegs(
      [
        '          - name: client 1/3',
        '            # `pnpm ... test -- --shard=1/3` silently ignores it.',
        "            args: '--shard=1/3'",
      ].join('\n')
    );
    expect(legs).toEqual([leg(1, 3)]);
  });
});

describe('readLegBlocks', () => {
  it("reads each block's filter and script, defaulting the script to the unit lane", () => {
    const contents = [
      '          - name: workers-server-utils-integration',
      "            filter: '--filter @bike4mind/workers --filter @bike4mind/server-utils'",
      "            script: 'test:integration'",
      '          - name: services',
      "            filter: '--filter @bike4mind/services'",
    ].join('\n');
    expect(readLegBlocks(contents)).toEqual([
      {
        name: 'workers-server-utils-integration',
        filter: '--filter @bike4mind/workers --filter @bike4mind/server-utils',
        script: 'test:integration',
        shard: '',
      },
      { name: 'services', filter: '--filter @bike4mind/services', script: 'test', shard: '' },
    ]);
  });

  it("reads a block's integration-filter as a second, test:integration lane of the same leg", () => {
    const contents = [
      '          - name: services-workers-integration',
      "            filter: '--filter @bike4mind/services'",
      "            integration-filter: '--filter @bike4mind/workers'",
      '          - name: misc',
      "            filter: '--filter !@bike4mind/services'",
    ].join('\n');
    expect(readLegBlocks(contents)).toEqual([
      { name: 'services-workers-integration', filter: '--filter @bike4mind/services', script: 'test', shard: '' },
      {
        name: 'services-workers-integration',
        filter: '--filter @bike4mind/workers',
        script: 'test:integration',
        shard: '',
      },
      { name: 'misc', filter: '--filter !@bike4mind/services', script: 'test', shard: '' },
    ]);
  });

  it('gives each lane its own shard args: `args` for the unit lane, `integration-args` for the other', () => {
    const contents = [
      '          - name: client-integration 2/2',
      "            filter: '--filter @bike4mind/core'",
      "            integration-filter: '--filter @bike4mind/client'",
      "            integration-args: '--shard=2/2'",
      '          - name: data 1/2',
      "            filter: '--filter @bike4mind/database'",
      "            args: '--shard=1/2'",
    ].join('\n');
    expect(readLegBlocks(contents)).toEqual([
      { name: 'client-integration 2/2', filter: '--filter @bike4mind/core', script: 'test', shard: '' },
      {
        name: 'client-integration 2/2',
        filter: '--filter @bike4mind/client',
        script: 'test:integration',
        shard: '--shard=2/2',
      },
      { name: 'data 1/2', filter: '--filter @bike4mind/database', script: 'test', shard: '--shard=1/2' },
    ]);
  });

  it('skips a block with no filter', () => {
    expect(readLegBlocks('      - name: Checkout\n        uses: actions/checkout@v4\n')).toEqual([]);
  });
});

describe('laneOwners', () => {
  const block = (name: string, filter: string, args = '') =>
    [
      `          - name: ${name}`,
      `            filter: '${filter}'`,
      ...(args ? [`            args: '${args}'`] : []),
    ].join('\n');

  it('counts a complete shard set as one owner', () => {
    const contents = [
      block('data 1/2', '--filter @bike4mind/database', '--shard=1/2'),
      block('data 2/2', '--filter @bike4mind/database', '--shard=2/2'),
    ].join('\n');
    expect(laneOwners(contents, 'test', '@bike4mind/database')).toHaveLength(1);
  });

  it('sees a package that is both sharded and run whole elsewhere', () => {
    const contents = [
      block('data 1/2', '--filter @bike4mind/database', '--shard=1/2'),
      block('data 2/2', '--filter @bike4mind/database', '--shard=2/2'),
      block('services', '--filter @bike4mind/services-core --filter @bike4mind/database'),
    ].join('\n');
    expect(laneOwners(contents, 'test', '@bike4mind/database')).toHaveLength(2);
  });
});

describe('readShardFilters', () => {
  it('strips the YAML quote pair, which belongs to the parser and not to bash', () => {
    expect(readShardFilters("            filter: '--filter @bike4mind/client'\n")).toEqual([
      '--filter @bike4mind/client',
    ]);
    expect(readShardFilters('            filter: "--filter @bike4mind/client"\n')).toEqual([
      '--filter @bike4mind/client',
    ]);
  });

  it('keeps quotes that are inside the value', () => {
    // The exact shape that made a leg match nothing: YAML strips only the outer double quotes,
    // so pnpm is handed `'!@bike4mind/client'` with the single quotes still attached.
    expect(readShardFilters('            filter: "--filter \'!@bike4mind/client\'"\n')).toEqual([
      "--filter '!@bike4mind/client'",
    ]);
  });

  it('reads an unquoted value as-is', () => {
    expect(readShardFilters('            filter: --filter @bike4mind/client\n')).toEqual([
      '--filter @bike4mind/client',
    ]);
  });

  it('finds every leg, in file order', () => {
    const contents = [
      '          - name: services',
      "            filter: '--filter @bike4mind/services'",
      '          - name: misc',
      "            filter: '--filter !@bike4mind/services'",
    ].join('\n');
    expect(readShardFilters(contents)).toEqual(['--filter @bike4mind/services', '--filter !@bike4mind/services']);
  });

  it('finds nothing when no filters are declared', () => {
    expect(readShardFilters("name: client\nargs: '--shard=1/3'\n")).toEqual([]);
  });
});
