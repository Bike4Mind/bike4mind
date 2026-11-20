import { ExpectedToolError, isExpectedToolError } from '@bike4mind/common';
import { describe, it, expect, vi } from 'vitest';
import { mathTool } from './index';

const evaluate = mathTool.implementation().toolFn;

describe('math_evaluate', () => {
  describe('single expressions', () => {
    it('should evaluate basic arithmetic', async () => {
      const result = await evaluate({ expression: '5 * 6 + 3' });
      expect(result).toBe('33');
    });

    it('should evaluate trigonometric functions', async () => {
      const result = await evaluate({ expression: 'sin(pi / 2)' });
      expect(result).toBe('1');
    });
  });

  describe('multi-statement semicolon-separated expressions', () => {
    it('should evaluate variable assignments and return the last result', async () => {
      const result = await evaluate({ expression: 'x = 5; y = 10; x * y' });
      expect(result).toBe('50');
    });

    it('should handle scientific notation with variable assignments', async () => {
      const result = await evaluate({
        expression: 'muE = 3.986004418e14; muM = 4.9048695e12; muE / muM',
      });
      expect(result).toBe('81.266268511323');
    });

    it('should return matrix/array results from multi-statement expressions', async () => {
      const result = await evaluate({ expression: 'a = 3; b = 4; [a, b]' });
      expect(result).toContain('3');
      expect(result).toContain('4');
    });

    it('should support complex multi-step calculations (orbital mechanics)', async () => {
      const result = await evaluate({
        expression:
          'muE = 3.986004418e14; muM = 4.9048695e12; d = 3.844e8; ratio = muE / muM; xb = d / (1 + ratio^(1/3)); [xb, ratio]',
      });
      // Should not throw - this is the exact pattern from the bug report
      expect(result).toContain('7.2099992795002e+7');
      expect(result).toContain('81.266268511323');
    });
  });

  describe('equation solving', () => {
    it('should solve equations with solve() syntax', async () => {
      const result = await evaluate({ expression: 'solve(x^2 - 4 = 0, x)' });
      expect(result).toContain('2');
      expect(result).toContain('-2');
    });
  });

  describe('plain arithmetic routing', () => {
    const failure = async (expression: string): Promise<Error> => {
      const error = await evaluate({ expression }).then(
        () => undefined,
        (e: unknown) => e
      );
      expect(error).toBeInstanceOf(Error);
      return error as Error;
    };

    it('evaluates a lone assignment directly', async () => {
      expect(await evaluate({ expression: 'x = 5' })).toBe('5');
      expect(await evaluate({ expression: 'a=3' })).toBe('3');
      expect(await evaluate({ expression: 'r = 2 * (3 + 4)' })).toBe('14');
    });

    it('evaluates comparisons directly', async () => {
      expect(await evaluate({ expression: '2 == 2' })).toBe('true');
      expect(await evaluate({ expression: '2 == 3' })).toBe('false');
      expect(await evaluate({ expression: '2 <= 3' })).toBe('true');
      expect(await evaluate({ expression: '2 >= 3' })).toBe('false');
      expect(await evaluate({ expression: '2 != 3' })).toBe('true');
    });

    it('evaluates newline-separated assignments without semicolons', async () => {
      expect(await evaluate({ expression: 'a = 3\nb = 4\na + b' })).toBe('7');
    });

    it('checks a symbol-free equality instead of trying to solve it', async () => {
      expect(await evaluate({ expression: '1 + 1 = 2' })).toBe('true');
      expect(await evaluate({ expression: '1 + 1 = 3' })).toBe('false');
    });

    it('still solves real equations and solve() calls', async () => {
      const quadratic = await evaluate({ expression: 'x^2 - 4 = 0' });
      expect(quadratic).toContain('2');
      expect(quadratic).toContain('-2');
      const viaSolve = await evaluate({ expression: 'solve(x^2 - 9 = 0, x)' });
      expect(viaSolve).toContain('3');
      expect(viaSolve).toContain('-3');
    });

    it('rejects an incomplete or chained equation with a clear message', async () => {
      expect((await failure('x^2 =')).message).toContain('Incomplete equation');
      expect((await failure('x^2 = 4 = 4')).message).toContain('more than one equals sign');
    });

    it('rejects double quotes and backslashes in an equation instead of interpolating them', async () => {
      for (const expression of ['x" + 1 + "y = 0', 'x^2 = "4"', 'x^2 - 4\\ = 0']) {
        const error = await failure(expression);
        expect(error).toBeInstanceOf(ExpectedToolError);
        expect(error.message).toContain('double quotes or backslashes');
      }
    });

    it('does not reject quotes in a directly evaluable string assignment', async () => {
      expect(await evaluate({ expression: 's = "a"' })).toBe('"a"');
    });
  });

  describe('precision', () => {
    it('should respect custom precision', async () => {
      const result = await evaluate({ expression: 'pi', precision: 5 });
      expect(result).toBe('3.1416');
    });
  });

  describe('sanitization', () => {
    it('strips trailing semicolon on a single statement', async () => {
      const result = await evaluate({ expression: '5 * 6 + 3;' });
      expect(result).toBe('33');
    });

    it('strips trailing semicolon from last statement in multi-statement expression', async () => {
      const result = await evaluate({ expression: 'a = 5; b = 10; a + b;' });
      expect(result).toBe('15');
    });

    // LLMs generate semicolon-separated assignments with inline // comments.
    // mathjs does not support // and fails with 'Value expected (char 1)' without this stripping.
    it('strips inline // comments from semicolon-separated statements (#7663)', async () => {
      const result = await evaluate({
        expression:
          'MR_SK75 = exp(1.5); // Core mass ratio - SK75\nMR_SK99 = exp(2.0); // Core mass ratio - SK99\nMR_SK75 + MR_SK99',
      });
      expect(result).not.toContain('Error:');
      expect(parseFloat(result)).toBeCloseTo(Math.exp(1.5) + Math.exp(2.0), 5);
    });

    it('strips a comment-only line between semicolon-separated statements', async () => {
      const result = await evaluate({
        expression: 'a = 3;\n// intermediate step\nb = 4;\na + b',
      });
      expect(result).toBe('7');
    });

    // LLMs generate /* block comments */ which mathjs does not support.
    it('strips /* block comments */ from multi-line expressions (#7780)', async () => {
      const result = await evaluate({
        expression:
          '/* Habitat dimensions */\ndiameter = 10;\nlength = 20;\nradius = diameter/2;\n\n/* Surface areas */\ncylindrical_wall_area = pi * diameter * length;\nend_cap_area = pi * radius^2;\ntotal_end_caps = 2 * end_cap_area;\ntotal_surface_area = cylindrical_wall_area + total_end_caps;\n\n[cylindrical_wall_area, total_end_caps, total_surface_area]',
      });
      // Verify actual computed values, not just absence of errors
      // cylindrical_wall_area = π x 10 x 20 ≈ 628.318, total_end_caps = 2 x π x 25 ≈ 157.079
      // total_surface_area = 250π ≈ 785.398
      expect(result).toContain('628');
      expect(result).toContain('157');
      expect(result).toContain('785');
    });
  });

  describe('error handling', () => {
    // Failures throw so the adapters record the tool call as failed; the message still reaches the model.
    const failure = async (expression: string): Promise<string> => {
      const error = await evaluate({ expression }).then(
        () => undefined,
        (e: unknown) => e
      );
      expect(error).toBeInstanceOf(Error);
      return (error as Error).message;
    };

    it('throws with the expression on invalid input', async () => {
      const message = await failure('???invalid');
      expect(message).toContain('Failed to evaluate math expression');
      expect(message).toContain('???invalid');
    });

    it('throws for natural language input', async () => {
      const message = await failure('no. of days');
      expect(message).toContain('Failed to evaluate math expression');
      expect(message).toContain('no. of days');
    });

    it('gives the generic hint for input with no resolvable symbol', async () => {
      expect(await failure('???invalid')).toContain('valid mathjs expression');
    });

    // LLM generates expression with unclosed parenthesis
    it('detects unclosed opening parenthesis (#7825)', async () => {
      const message = await failure('(2 + 3');
      expect(message).toContain('Unbalanced parentheses');
      expect(message).toContain('unclosed opening parenthesis');
    });

    it('detects unexpected closing parenthesis', async () => {
      const message = await failure('2 + 3)');
      expect(message).toContain('Unbalanced parentheses');
      expect(message).toContain('unexpected closing parenthesis');
    });

    it('still evaluates valid nested parentheses', async () => {
      const result = await evaluate({ expression: '((2 + 3) * (4 - 1))' });
      expect(result).toBe('15');
    });

    // LLM references a variable it never assigned (e.g. forgot the
    // "cashPrior = ..." statement). Surface a targeted, self-correctable message that names
    // the symbol instead of the misleading generic "numbers and operators only" hint.
    it('throws a targeted message naming the undefined symbol (#8626)', async () => {
      const message = await failure(
        'shortDebtRecent = 5782931; currentRatioPrior = (cashPrior + 547390) / shortDebtRecent; currentRatioPrior'
      );
      expect(message).toContain('Failed to evaluate math expression');
      expect(message).toContain('cashPrior');
      expect(message).toContain('never assigned a value');
      // Should NOT fall back to the misleading natural-language hint
      expect(message).not.toContain('no natural language');
    });

    it('names the undefined symbol for a bare unassigned variable', async () => {
      const message = await failure('foo + 1');
      expect(message).toContain('foo');
      expect(message).toContain('never assigned a value');
    });

    // The shape a model looped on in QA: a list then max() of it.
    it('evaluates a list assignment followed by max()', async () => {
      expect(await evaluate({ expression: 'values = [3, 9, 4]; max(values)' })).toBe('9');
    });

    it('throws for JavaScript spread syntax', async () => {
      expect(await failure('values = [3, 9, 4]; max(...values)')).toContain('Failed to evaluate math expression');
    });
  });
});

it.each(['m = [1,2,3]; m(1:3)', 'sin([1,2])', '[1,2;3]', '1 m + 2'])(
  'returns a recoverable tool failure for invalid mathjs input: %s',
  async expression => {
    await expect(evaluate({ expression })).rejects.toBeInstanceOf(ExpectedToolError);
  }
);

it('keeps a throw from the tool itself out of the expected failures', async () => {
  vi.resetModules();
  vi.doMock('mathjs', async importOriginal => {
    const actual = await importOriginal<typeof import('mathjs')>();
    return {
      ...actual,
      create: (...args: Parameters<typeof actual.create>) => ({
        ...actual.create(...args),
        evaluate: () => 1,
        typeOf: () => {
          throw new TypeError('formatter defect');
        },
      }),
    };
  });
  try {
    const { mathTool: isolated } = await import('./index');
    const error = await isolated
      .implementation()
      .toolFn({ expression: '1 + 1' })
      .then(
        () => undefined,
        (e: unknown) => e
      );
    expect(error).toBeInstanceOf(Error);
    // Fresh module graph: compare by name, as the adapters do, not by class identity.
    expect(isExpectedToolError(error)).toBe(false);
    expect((error as Error).message).toContain('formatter defect');
  } finally {
    vi.doUnmock('mathjs');
    vi.resetModules();
  }
});
