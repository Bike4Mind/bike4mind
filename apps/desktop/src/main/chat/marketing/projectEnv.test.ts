import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MAX_ENV_FILE_BYTES, readProjectEnv } from './projectEnv';

async function project(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'b4m-marketing-env-'));
  await Promise.all(Object.entries(files).map(([name, text]) => writeFile(join(root, name), text)));
  return root;
}

describe('readProjectEnv', () => {
  it('returns only the named keys, .env.local winning over .env', async () => {
    const root = await project({
      '.env': 'DEMO_USER=from-env\nDEMO_PASSWORD="env pass"\n',
      '.env.local': "# local overrides\nexport DEMO_USER='from-local'\n",
    });

    expect(await readProjectEnv(root, ['DEMO_USER', 'DEMO_PASSWORD', 'MISSING_NAME'])).toEqual({
      DEMO_USER: 'from-local',
      DEMO_PASSWORD: 'env pass',
    });
  });

  it('never returns unnamed keys', async () => {
    const root = await project({ '.env': 'SECRET_TOKEN=abc\nDEMO_USER=demo\n__proto__=x\n' });

    const values = await readProjectEnv(root, ['DEMO_USER']);

    expect(values).toEqual({ DEMO_USER: 'demo' });
    expect(Object.keys(values)).toEqual(['DEMO_USER']);
  });

  it('parses comments, blank lines, inline comments and = inside values', async () => {
    const root = await project({
      '.env': ['', '# comment', 'A=one # trailing', 'B="two # kept"', 'C=x=y', '  D = spaced  ', 'not a line'].join(
        '\n'
      ),
    });

    expect(await readProjectEnv(root, ['A', 'B', 'C', 'D'])).toEqual({
      A: 'one',
      B: 'two # kept',
      C: 'x=y',
      D: 'spaced',
    });
  });

  it('returns nothing when neither file exists', async () => {
    expect(await readProjectEnv(await project({}), ['DEMO_USER'])).toEqual({});
  });

  it('refuses an env file over the size limit', async () => {
    const root = await project({ '.env.local': `DEMO_USER=demo\n${'#'.repeat(MAX_ENV_FILE_BYTES)}\n` });

    await expect(readProjectEnv(root, ['DEMO_USER'])).rejects.toThrow(/\.env\.local is larger than/);
  });
});
