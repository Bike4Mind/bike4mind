import { describe, expect, it } from 'vitest';
import { execProcess } from './exec';

const node = process.execPath;

describe('execProcess', () => {
  it('returns output and a zero code', async () => {
    const result = await execProcess(node, ['-e', 'process.stdout.write("hi")'], { timeoutMs: 10_000 });
    expect(result).toEqual({ stdout: 'hi', stderr: '', code: 0 });
  });

  it('reports a non-zero exit as a code with its stderr, not a rejection', async () => {
    const result = await execProcess(node, ['-e', 'process.stderr.write("bad"); process.exit(3)'], {
      timeoutMs: 10_000,
    });
    expect(result).toMatchObject({ stderr: 'bad', code: 3 });
  });

  it('rejects a program that is not there', async () => {
    await expect(execProcess('b4m-no-such-program', [], { timeoutMs: 10_000 })).rejects.toThrow();
  });

  it('rejects once the timeout kills the process', async () => {
    await expect(execProcess(node, ['-e', 'setTimeout(() => {}, 10000)'], { timeoutMs: 100 })).rejects.toThrow();
  });
});
