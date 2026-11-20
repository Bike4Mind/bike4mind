import { ExpectedToolError } from '@bike4mind/common';
import { Logger } from '@bike4mind/observability';
import { ToolDefinition } from '../../base/types';
import type { MathJsInstance } from 'mathjs';

// Built on first use, not at import: create(all) instantiates the whole mathjs
// function set (~0.5 s), and this module is loaded by every CLI launch through
// the tool registry whether or not the math tool ever runs.
let mathInstance: Promise<MathJsInstance> | null = null;

function loadMath(): Promise<MathJsInstance> {
  mathInstance ??= import('mathjs')
    .then(({ create, all }) =>
      create(all, {
        number: 'BigNumber',
        precision: 14,
      })
    )
    .catch((error: unknown) => {
      mathInstance = null; // let the next call retry rather than fail for the life of the process
      throw error;
    });
  return mathInstance;
}

interface MathParams {
  expression: string;
  precision?: number;
}

/**
 * Format a scalar result. Integers render in full via fixed notation so large
 * values don't come back in scientific notation (e.g. 1219326221002896 as
 * "1.2e+15"), which makes some models treat it as not-the-answer and re-call the
 * tool in a loop. Non-integers keep the default formatter, where `precision` is
 * significant figures (fixed notation would reinterpret it as decimal places and
 * could round a small result to 0).
 */
function formatResult(math: MathJsInstance, value: unknown, precision?: number): string {
  // mathjs result types (BigNumber, etc.) are handled at runtime; cast for the
  // typed signatures.
  const v = value as Parameters<typeof math.format>[0];
  // Only scalar integers get fixed notation. Guard on the scalar type first:
  // isInteger on a Matrix/Array returns an element-wise (truthy) result, which
  // would wrongly force fixed notation onto non-integer vector results.
  const type = math.typeOf(v);
  if ((type === 'number' || type === 'BigNumber' || type === 'bigint') && math.isInteger(v as number)) {
    return math.format(v, { notation: 'fixed' });
  }
  return math.format(v, { precision });
}

/**
 * Thrown for an expression the tool cannot evaluate. A throw (not an "Error: ..." return value) is
 * what makes the adapters record the call as failed; they still pass the message to the model.
 */
class MathEvaluationError extends ExpectedToolError {}

/**
 * mathjs rejected the expression itself. Only this becomes a MathEvaluationError: a throw from the
 * tool's own code is a defect and must keep its error-level log.
 */
class MathInputError extends Error {}

function evaluateInput<T>(evaluate: () => T): T {
  try {
    return evaluate();
  } catch (error: unknown) {
    throw new MathInputError(error instanceof Error ? error.message : 'Unknown error');
  }
}

/**
 * Evaluate an `=`-bearing expression without the solver when mathjs can: a single assignment or a
 * comparison ("x = 5", "2 == 2"), or an equality of two symbol-free sides ("1 + 1 = 2"). Returns
 * null when a side has an unknown symbol or is not plain arithmetic, so it falls to the solver.
 */
function evaluateWithoutSolver(math: MathJsInstance, expression: string): { value: unknown } | null {
  try {
    const value = math.evaluate(expression, {});
    return { value: math.typeOf(value) === 'ResultSet' ? value.entries[value.entries.length - 1] : value };
  } catch {
    // not a valid assignment or comparison as written
  }
  const sides = expression.split('=');
  if (sides.length !== 2 || sides.some(side => side.trim() === '')) return null;
  try {
    const [left, right] = sides.map(side => math.evaluate(side, {}));
    return { value: math.equal(left, right) };
  } catch {
    return null;
  }
}

async function evaluateMath(params: MathParams): Promise<string> {
  Logger.globalInstance.log('🔢 Math Tool: Starting evaluation of expression:', params.expression);

  const math = await loadMath();
  try {
    let expression = params.expression.trim();

    // Strip block comments /* ... */ and line comments // (not supported by mathjs)
    expression = expression.replace(/\/\*[\s\S]*?\*\//g, '');
    expression = expression.replace(/\/\/[^\n]*/g, '');
    // Remove trailing semicolons and clean up empty lines
    expression = expression
      .split('\n')
      .map(line => line.trim())
      .filter(line => line.length > 0)
      .join('\n')
      .replace(/;\s*$/, '');

    // Validate balanced parentheses before evaluation
    let depth = 0;
    for (const char of expression) {
      if (char === '(') depth++;
      if (char === ')') depth--;
      if (depth < 0) break;
    }
    if (depth !== 0) {
      const issue = depth > 0 ? `${depth} unclosed opening parenthesis` : `unexpected closing parenthesis`;
      throw new MathEvaluationError(
        `Unbalanced parentheses in expression "${params.expression}". Found ${issue}. Please fix the parentheses and try again.`
      );
    }

    // Handle multi-statement semicolon-separated expressions (e.g., "muE=3.986e14; d=3.844e8; muE/d")
    // mathjs natively supports these and returns a ResultSet - we extract the last result
    if (expression.includes(';')) {
      Logger.globalInstance.log('🔢 Math Tool: Detected multi-statement expression, evaluating with shared scope...');
      const result = evaluateInput(() => math.evaluate(expression));

      // math.evaluate returns a ResultSet for semicolon-separated expressions
      if (math.typeOf(result) === 'ResultSet') {
        const entries = result.entries;
        const lastResult = entries[entries.length - 1];

        if (math.typeOf(lastResult) === 'Matrix') {
          return `Matrix result:\n${math.format(lastResult, { precision: params.precision })}`;
        }

        return formatResult(math, lastResult, params.precision);
      }

      return formatResult(math, result, params.precision);
    }

    const hasSolveCall = /solve\s*\(/.test(expression);
    const direct = expression.includes('=') && !hasSolveCall ? evaluateWithoutSolver(math, expression) : null;

    // Handle different equation formats that LLMs might generate
    if (!direct && (expression.includes('=') || hasSolveCall)) {
      Logger.globalInstance.log('🔢 Math Tool: Detected equation, processing...');

      // Extract equation from various solve() formats
      const solveMatch = matchSolveCall(expression);
      if (solveMatch) {
        const [leftSide, rightSide] = solveMatch;
        expression = `${leftSide.trim()} = ${rightSide.trim()}`;
        Logger.globalInstance.log('🔢 Math Tool: Extracted equation from solve():', expression);
      }

      // Handle direct equations (e.g., "5x² + 6x + 1 = 0")
      if (expression.includes('=')) {
        const sides = expression.split('=').map(s => s.trim());
        if (sides.length > 2) {
          throw new MathEvaluationError(
            `Cannot solve "${params.expression}": it has more than one equals sign. Write a single equation such as "x^2 - 4 = 0".`
          );
        }
        const [leftSide, rightSide] = sides;
        if (!leftSide || !rightSide) {
          throw new MathEvaluationError(
            `Incomplete equation "${params.expression}": both sides of the equals sign need an expression.`
          );
        }
        // The sides are embedded in a double-quoted solve("...") string below.
        if (/["\\]/.test(expression)) {
          throw new MathEvaluationError(
            `Cannot solve "${params.expression}": equations cannot contain double quotes or backslashes.`
          );
        }

        // Detect variable in the equation
        const variableMatch = leftSide.match(/([a-zA-Z])/);
        const variable = variableMatch ? variableMatch[1] : 'x';

        Logger.globalInstance.log('🔢 Math Tool: Solving equation with variable:', variable);

        // Convert to standard form (everything on left side = 0)
        const equation = rightSide === '0' ? leftSide : `(${leftSide}) - (${rightSide})`;

        // Try different solving approaches
        let solutions;
        try {
          // Method 1: Use mathjs solve function with string format
          try {
            solutions = math.evaluate(`solve("${equation} = 0", "${variable}")`);
            Logger.globalInstance.log('🔢 Math Tool: Solutions found (method 1):', solutions);
          } catch (e1) {
            Logger.globalInstance.log('🔢 Math Tool: Method 1 failed, trying method 2...');

            // Method 2: Simplify first, then solve
            try {
              const simplified = math.simplify(equation);
              solutions = math.evaluate(`solve("${simplified} = 0", "${variable}")`);
              Logger.globalInstance.log('🔢 Math Tool: Solutions found (method 2):', solutions);
            } catch (e2) {
              Logger.globalInstance.log('🔢 Math Tool: Method 2 failed, trying method 3...');

              // Method 3: For quadratic equations, use alternative approach
              if (equation.includes('^2') || equation.includes('**2')) {
                try {
                  // Extract coefficients for quadratic formula
                  const quadraticResult = solveQuadratic(equation, variable);
                  if (quadraticResult) {
                    return quadraticResult;
                  }
                } catch (e3) {
                  Logger.globalInstance.log('🔢 Math Tool: Quadratic method failed');
                }
              }

              throw e2;
            }
          }
        } catch (solveError) {
          Logger.globalInstance.debug('❌ Math Tool: Solve error:', solveError);
          throw new MathInputError(
            `Could not solve equation "${expression}". The equation format may not be supported or may have no real solutions.`
          );
        }

        if (solutions === null || solutions === undefined) {
          return 'No solutions found for this equation.';
        }

        return Array.isArray(solutions)
          ? `Solutions: ${solutions.map(s => `${variable} = ${math.format(s, { precision: params.precision })}`).join(', ')}`
          : `Solution: ${variable} = ${math.format(solutions, { precision: params.precision })}`;
      }
    }

    // Regular expression evaluation
    Logger.globalInstance.log('🔢 Math Tool: Evaluating expression...');
    const result = direct ? direct.value : evaluateInput(() => math.evaluate(expression));
    Logger.globalInstance.log('🔢 Math Tool: Raw result:', result);

    if (math.typeOf(result) === 'Matrix') {
      Logger.globalInstance.log('🔢 Math Tool: Formatting matrix result');
      return `Matrix result:\n${math.format(result, { precision: params.precision })}`;
    }

    const formattedResult = formatResult(math, result, params.precision);
    Logger.globalInstance.log('🔢 Math Tool: Final formatted result:', formattedResult);
    return formattedResult;
  } catch (error: unknown) {
    if (error instanceof MathEvaluationError) throw error;
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    // Same message either way, so the model sees no difference; only the log level does.
    const FailureError = error instanceof MathInputError ? MathEvaluationError : Error;

    // Undefined symbol = the expression uses a variable that was never assigned a value
    // (e.g. "currentRatio = (cashPrior + 100) / debt" without a prior "cashPrior = ..." statement).
    // mathjs throws "Undefined symbol <name>"; give a targeted, self-correctable message instead of
    // the generic "numbers and operators only" hint, which is misleading here.
    const undefinedSymbol = errorMessage.match(/Undefined symbol (\w+)/);
    if (undefinedSymbol) {
      const symbol = undefinedSymbol[1];
      throw new FailureError(
        `Failed to evaluate math expression "${params.expression}". Reason: the symbol "${symbol}" is used but never assigned a value. Assign it first with a semicolon-separated statement (e.g. "${symbol} = <value>; ...") before referencing it, then try again.`
      );
    }

    throw new FailureError(
      `Failed to evaluate math expression "${params.expression}". Reason: ${errorMessage}. Please provide a valid mathjs expression (no natural language or JavaScript syntax).`
    );
  }
}

// Helper function to solve quadratic equations using the quadratic formula
function solveQuadratic(equation: string, variable: string): string | null {
  try {
    // Normalize the equation format and remove spaces
    const normalized = equation.replace(/\*\*/g, '^').replace(/\s/g, '');

    // More robust pattern to extract coefficients for ax^2 + bx + c
    // Handle cases like: x^2-4, 5*x^2+6*x+1, etc.
    const patterns = [
      // Pattern 1: a*x^2+b*x+c or variations
      new RegExp(`([+-]?\\d*\\.?\\d*)\\*?${variable}\\^2([+-]\\d*\\.?\\d*)\\*?${variable}([+-]\\d*\\.?\\d*)`),
      // Pattern 2: x^2+c (no x term)
      new RegExp(`([+-]?\\d*\\.?\\d*)\\*?${variable}\\^2([+-]\\d*\\.?\\d*)`),
      // Pattern 3: ax^2+bx (no constant)
      new RegExp(`([+-]?\\d*\\.?\\d*)\\*?${variable}\\^2([+-]\\d*\\.?\\d*)\\*?${variable}$`),
      // Pattern 4: just x^2 (coefficient 1)
      new RegExp(`${variable}\\^2([+-]\\d*\\.?\\d*)`),
    ];

    let a = 0,
      b = 0,
      c = 0;
    let matched = false;

    for (const pattern of patterns) {
      const match = normalized.match(pattern);
      if (match) {
        matched = true;
        if (match.length >= 4) {
          // ax^2 + bx + c format
          a = parseFloat(match[1] === '' || match[1] === '+' ? '1' : match[1] === '-' ? '-1' : match[1]);
          b = parseFloat(match[2] === '' || match[2] === '+' ? '1' : match[2] === '-' ? '-1' : match[2]);
          c = parseFloat(match[3] || '0');
        } else if (match.length === 3) {
          // ax^2 + c format (no b term) or ax^2 + bx format (no c term)
          a = parseFloat(match[1] === '' || match[1] === '+' ? '1' : match[1] === '-' ? '-1' : match[1]);
          if (match[2].includes(variable)) {
            // ax^2 + bx format
            b = parseFloat(match[2] === '' || match[2] === '+' ? '1' : match[2] === '-' ? '-1' : match[2]);
            c = 0;
          } else {
            // ax^2 + c format
            b = 0;
            c = parseFloat(match[2] || '0');
          }
        } else if (match.length === 2) {
          // x^2 + c format
          a = 1;
          b = 0;
          c = parseFloat(match[1] || '0');
        }
        break;
      }
    }

    if (!matched || a === 0) return null; // Not a quadratic equation

    Logger.globalInstance.log(`🔢 Math Tool: Quadratic coefficients: a=${a}, b=${b}, c=${c}`);

    const discriminant = b * b - 4 * a * c;

    if (discriminant < 0) {
      return `No real solutions (discriminant = ${discriminant})`;
    } else if (discriminant === 0) {
      const x = -b / (2 * a);
      return `Solution: ${variable} = ${x}`;
    } else {
      const x1 = (-b + Math.sqrt(discriminant)) / (2 * a);
      const x2 = (-b - Math.sqrt(discriminant)) / (2 * a);
      return `Solutions: ${variable} = ${x1}, ${variable} = ${x2}`;
    }
  } catch (error) {
    Logger.globalInstance.log('🔢 Math Tool: Quadratic formula method failed:', error);
    return null;
  }
}

const WHITESPACE = /\s/;

/** First index >= i whose char is in `stops` (or s.length); amortized linear over nondecreasing i. */
function forwardFinder(s: string, stops: string): (i: number) => number {
  let from = s.length + 1;
  let at = s.length;
  return i => {
    if (i < from || i > at) {
      from = i;
      at = i;
      while (at < s.length && !stops.includes(s[at])) at++;
    }
    return at;
  };
}

/** `,\s*([a-zA-Z]\w*)\s*\)` read from just after the comma: the variable name, or null. */
function matchVariableTail(s: string, i: number): string | null {
  while (i < s.length && WHITESPACE.test(s[i])) i++;
  const start = i;
  if (!/[a-zA-Z]/.test(s[i] ?? '')) return null;
  while (i < s.length && /\w/.test(s[i])) i++;
  const name = s.slice(start, i);
  while (i < s.length && WHITESPACE.test(s[i])) i++;
  return s[i] === ')' ? name : null;
}

/**
 * First match of /solve\s*\(([^,=]+)=([^,)]+)(?:,\s*([a-zA-Z]\w*)\s*)?\)/ as [left, right, variable],
 * untrimmed. Every regex form rescans the rest of the input from each repeated `solve(` opener, so
 * this caches the next stop character across openers.
 */
export function matchSolveCall(s: string): [string, string, string | undefined] | null {
  const nextEqualsOrComma = forwardFinder(s, '=,');
  const nextCommaOrParen = forwardFinder(s, ',)');
  let tailAt = -1;
  let tail: string | null = null;
  for (let at = s.indexOf('solve'); at !== -1; at = s.indexOf('solve', at + 1)) {
    let i = at + 5;
    while (i < s.length && WHITESPACE.test(s[i])) i++;
    if (s[i] !== '(') continue;
    const equals = nextEqualsOrComma(i + 1);
    if (equals === i + 1 || s[equals] !== '=') continue;
    const stop = nextCommaOrParen(equals + 1);
    if (stop === equals + 1 || stop === s.length) continue;
    const left = s.slice(i + 1, equals);
    const right = s.slice(equals + 1, stop);
    if (s[stop] === ')') return [left, right, undefined];
    if (stop !== tailAt) {
      tailAt = stop;
      tail = matchVariableTail(s, stop + 1);
    }
    if (tail !== null) return [left, right, tail];
  }
  return null;
}

export const mathTool: ToolDefinition = {
  name: 'math_evaluate',
  implementation: () => ({
    toolFn: value => evaluateMath(value as MathParams),
    toolSchema: {
      name: 'math_evaluate',
      description: `Evaluate mathjs expressions. Use 1-based square-bracket indexing: m[1:7], not m(1:7). Element-wise operations: A .* B; map(M, sin), not sin(M). Convert compatible units before combining; never add unitless numbers to unit quantities. Semicolon-separated assignments share scope ("x=5; x*2" returns 10). No loops, comments, JavaScript or programming constructs. On error, correct the expression rather than resending it.

Present mathematical work in your response using LaTeX: $...$ inline, $$...$$ for display equations. Inline spans are only rendered as math when they contain a backslash command, so write $\\int_0^3 x^2 dx = 9$ rather than $x^2 = 9$. That rendering is part of your response text, not a tool call.`,
      parameters: {
        type: 'object',
        properties: {
          expression: {
            type: 'string',
            description:
              'Mathjs expression, such as "5*6+3", "sin(pi/4)", or "a=3;b=4;[a,b]". Assign variables before using them.',
          },
          precision: {
            type: 'number',
            description: 'Number of significant digits (default: 14)',
            minimum: 1,
            maximum: 64,
          },
        },
        required: ['expression'],
      },
    },
  }),
};
