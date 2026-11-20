import { describe, it, expect } from 'vitest';
import { mathTool } from './index';

const evaluate = mathTool.implementation().toolFn;

const calc = (expression: string, precision?: number): Promise<unknown> => evaluate({ expression, precision });

const failure = async (expression: string): Promise<string> => {
  const error = await calc(expression).then(
    () => undefined,
    (e: unknown) => e
  );
  expect(error).toBeInstanceOf(Error);
  return (error as Error).message;
};

describe('math_evaluate arithmetic', () => {
  describe('basic operators', () => {
    it.each([
      ['7 + 3', '10'],
      ['7 - 10', '-3'],
      ['6 * 7', '42'],
      ['7 / 2', '3.5'],
      ['2 ^ 10', '1024'],
      ['10 % 3', '1'],
    ])('evaluates %s', async (expression, expected) => {
      expect(await calc(expression)).toBe(expected);
    });
  });

  describe('operator precedence', () => {
    it.each([
      ['2 + 3 * 4', '14'],
      ['2 * 3 ^ 2', '18'],
      ['10 - 4 - 3', '3'],
      ['100 / 10 / 5', '2'],
      ['2 ^ 3 ^ 2', '512'],
      ['-2 ^ 2', '-4'],
    ])('evaluates %s', async (expression, expected) => {
      expect(await calc(expression)).toBe(expected);
    });

    it('lets parentheses override precedence', async () => {
      expect(await calc('(2 + 3) * 4')).toBe('20');
      expect(await calc('(-2) ^ 2')).toBe('4');
      expect(await calc('(2 ^ 3) ^ 2')).toBe('64');
    });

    it('evaluates deeply nested parentheses', async () => {
      expect(await calc('((1 + 2) * (3 + (4 - 1))) / 3')).toBe('6');
      expect(await calc('(((((5)))))')).toBe('5');
    });
  });

  describe('unary operators', () => {
    it.each([
      ['-5', '-5'],
      ['+5', '5'],
      ['--5', '5'],
      ['-(-3)', '3'],
      ['3 - -2', '5'],
      ['3 + +2', '5'],
      ['2 * -3', '-6'],
    ])('evaluates %s', async (expression, expected) => {
      expect(await calc(expression)).toBe(expected);
    });
  });

  describe('implicit multiplication', () => {
    it('multiplies a number by a parenthesized group', async () => {
      expect(await calc('2(3 + 4)')).toBe('14');
    });

    it('multiplies adjacent parenthesized groups', async () => {
      expect(await calc('(1 + 2)(3 + 4)')).toBe('21');
    });

    it('multiplies a number by a constant', async () => {
      expect(await calc('2 pi')).toBe('6.2831853071796');
    });

    it('rejects two adjacent numbers', async () => {
      expect(await failure('3 4')).toContain('Failed to evaluate math expression');
    });
  });

  describe('decimals and BigNumber precision', () => {
    it('avoids binary floating point error', async () => {
      expect(await calc('0.1 + 0.2')).toBe('0.3');
      expect(await calc('0.1 * 3')).toBe('0.3');
    });

    it('rounds non-terminating results to 14 significant digits by default', async () => {
      expect(await calc('1 / 3')).toBe('0.33333333333333');
    });

    it('keeps small magnitudes in scientific notation', async () => {
      expect(await calc('1e-7')).toBe('1e-7');
    });
  });

  describe('large integers', () => {
    it('uses fixed notation, never scientific', async () => {
      expect(await calc('10 ^ 20')).toBe('100000000000000000000');
      expect(await calc('1e21')).toBe('1000000000000000000000');
      expect(await calc('1e15')).toBe('1000000000000000');
      expect(await calc('1.5e20')).toBe('150000000000000000000');
    });

    it('multiplies integers beyond the double range', async () => {
      expect(await calc('99999999999999999999 * 99999999999999999999')).toBe(
        '10000000000000000000000000000000000000000'
      );
    });

    // Results are rounded to the 14 significant digits the instance is configured with.
    it('rounds integers past 14 significant digits and pads with zeros', async () => {
      expect(await calc('2 ^ 64')).toBe('18446744073710000000');
      expect(await calc('123456789012345678901234567890 + 1')).toBe('123456789012350000000000000000');
    });
  });

  describe('division by zero', () => {
    it('returns Infinity rather than throwing', async () => {
      expect(await calc('1 / 0')).toBe('Infinity');
      expect(await calc('-1 / 0')).toBe('-Infinity');
    });

    it('returns NaN for 0 / 0', async () => {
      expect(await calc('0 / 0')).toBe('NaN');
    });

    it('returns the dividend for modulo by zero', async () => {
      expect(await calc('5 % 0')).toBe('5');
    });
  });

  describe('exponents', () => {
    it.each([
      ['2 ^ -1', '0.5'],
      ['2 ^ -2', '0.25'],
      ['2 ^ (-1)', '0.5'],
      ['10 ^ -3', '0.001'],
      ['4 ^ 0.5', '2'],
      ['0 ^ 0', '1'],
    ])('evaluates %s', async (expression, expected) => {
      expect(await calc(expression)).toBe(expected);
    });

    it('does not support the ** operator', async () => {
      expect(await failure('2 ** 3')).toContain('Failed to evaluate math expression');
    });
  });

  describe('modulo', () => {
    it('takes the sign of the divisor, like floored modulo', async () => {
      expect(await calc('-7 % 3')).toBe('2');
      expect(await calc('mod(-7, 3)')).toBe('2');
    });

    it('supports fractional operands', async () => {
      expect(await calc('7.5 % 2')).toBe('1.5');
    });

    it('supports the mod keyword operator', async () => {
      expect(await calc('10 mod 3')).toBe('1');
    });
  });

  describe('precision parameter', () => {
    it('sets significant digits for non-integers', async () => {
      expect(await calc('1 / 3', 5)).toBe('0.33333');
      expect(await calc('2 / 3', 3)).toBe('0.667');
      expect(await calc('1 / 3', 1)).toBe('0.3');
    });

    it('does not pad a short result', async () => {
      expect(await calc('7 / 2', 2)).toBe('3.5');
    });

    it('does not round integers', async () => {
      expect(await calc('123456 * 10', 2)).toBe('1234560');
    });

    // The instance is built with precision 14, so a larger request cannot add digits.
    it('cannot exceed the 14 digits the instance computes with', async () => {
      expect(await calc('pi', 20)).toBe('3.1415926535898');
    });
  });

  describe('whitespace and comment stripping', () => {
    it('ignores surrounding and repeated whitespace', async () => {
      expect(await calc('   1 +    2   ')).toBe('3');
    });

    it('accepts a newline between operands', async () => {
      expect(await calc('1 +\n2')).toBe('3');
    });

    it('ignores leading and trailing blank lines', async () => {
      expect(await calc('\n\n1 + 2\n\n')).toBe('3');
    });

    it('strips a trailing semicolon, with or without space before it', async () => {
      expect(await calc('1 + 2;')).toBe('3');
      expect(await calc('1 + 2 ;  ')).toBe('3');
    });

    it('strips a line comment and a block comment', async () => {
      expect(await calc('1 + 2 // three')).toBe('3');
      expect(await calc('1 /* one */ + 2')).toBe('3');
    });

    it('strips a multi-line block comment', async () => {
      expect(await calc('/* sum\nof two */\n1 + 2')).toBe('3');
    });
  });

  describe('errors', () => {
    it('reports an unclosed parenthesis with the count', async () => {
      const message = await failure('((1 + 2');
      expect(message).toContain('Unbalanced parentheses');
      expect(message).toContain('2 unclosed opening parenthesis');
    });

    it('reports an unexpected closing parenthesis', async () => {
      const message = await failure('1 + 2)');
      expect(message).toContain('Unbalanced parentheses');
      expect(message).toContain('unexpected closing parenthesis');
    });

    it('flags a closing parenthesis that precedes its opener', async () => {
      expect(await failure(')(')).toContain('unexpected closing parenthesis');
    });

    it('includes the original expression in the message', async () => {
      expect(await failure('(1 + 2')).toContain('"(1 + 2"');
    });

    it.each(['1 +', '* 2', '1 2 +'])('throws for the malformed expression %s', async expression => {
      expect(await failure(expression)).toContain('Failed to evaluate math expression');
    });

    // Documents current behaviour: nothing to evaluate yields the string "undefined", not an error.
    it('returns "undefined" for an empty or comment-only expression', async () => {
      expect(await calc('')).toBe('undefined');
      expect(await calc('   ')).toBe('undefined');
      expect(await calc('// nothing')).toBe('undefined');
    });
  });

  describe('multi-statement scope', () => {
    it('shares assigned variables across statements', async () => {
      expect(await calc('a=3; b=4; a*b')).toBe('12');
    });

    it('accepts statements on separate lines with a trailing semicolon', async () => {
      expect(await calc('a = 3;\nb = 4;\na * b;')).toBe('12');
    });

    it('lets a variable be reassigned from its own value', async () => {
      expect(await calc('a = 3; a = a + 1; a')).toBe('4');
    });

    it('returns the value of a final assignment once the trailing semicolon is stripped', async () => {
      expect(await calc('a = 3; b = 4;')).toBe('4');
    });

    it('applies precedence inside later statements', async () => {
      expect(await calc('x = 2; x ^ 2 + x')).toBe('6');
    });

    it('applies precision to the last statement', async () => {
      expect(await calc('a = 1; b = 3; a / b', 4)).toBe('0.3333');
    });

    // Documents current behaviour: a doubled semicolon leaves an empty final statement.
    it('returns "undefined" when the last statement is empty', async () => {
      expect(await calc('1 + 2;;')).toBe('undefined');
    });
  });
});
