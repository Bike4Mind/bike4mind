import { describe, it, expect } from 'vitest';
import {
  FUNCTION_CALL_GLUE_PY,
  FUNCTION_RESULT_TOO_LARGE_MESSAGE,
  FUNCTION_RESULT_TOO_LARGE_PREFIX,
  FUNCTION_TOOL_CALL_OUTSIDE_RUN_MESSAGE,
  functionCallGluePy,
  functionResultTooLargeMessage,
} from './functionCallGlue';

describe('functionCallGluePy', () => {
  it('keeps the browser glue at 5 MB, the server runtime ceiling', () => {
    expect(FUNCTION_CALL_GLUE_PY).toBe(functionCallGluePy(5 * 1024 * 1024));
    expect(FUNCTION_CALL_GLUE_PY).toContain('_MAX_RESULT_BYTES = 5242880\n');
    expect(FUNCTION_CALL_GLUE_PY).toContain(`raise _FunctionCallError('${FUNCTION_RESULT_TOO_LARGE_MESSAGE}')`);
    expect(FUNCTION_RESULT_TOO_LARGE_MESSAGE).toBe('The function returned a result larger than 5 MB.');
  });

  it('writes another cap into the glue and its refusal', () => {
    const glue = functionCallGluePy(5 * 1024 * 1024);
    expect(glue).toContain('_MAX_RESULT_BYTES = 5242880\n');
    expect(glue).toContain(`raise _FunctionCallError('${FUNCTION_RESULT_TOO_LARGE_PREFIX} 5 MB.')`);
    expect(functionResultTooLargeMessage(1000)).toBe(`${FUNCTION_RESULT_TOO_LARGE_PREFIX} 1000 bytes.`);
  });

  it('refuses a cap that is not a positive whole number', () => {
    for (const bad of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 2]) {
      expect(() => functionCallGluePy(bad)).toThrow(RangeError);
    }
  });

  it('makes tool calls only when the server asks for it; the browser glue answers every call unavailable', () => {
    const plain = functionCallGluePy(1024);
    const tools = functionCallGluePy(1024, { toolLimit: 3 });
    expect(plain).not.toContain('_B4M_TOOL_LIMIT');
    expect(plain).not.toContain('_fn_tool_journal_json');
    expect(plain).toContain("        return {'ok': False, 'reason': 'unavailable'}\n");
    expect(plain).toContain('    tool_state = _b4m_install_tool_stub()\n    try:\n');
    expect(tools).not.toContain('_b4m_install_tool_stub');
    expect(tools).toContain("sys.modules['b4m_tools'] = module");
    expect(tools).toContain('_B4M_TOOL_LIMIT = 3\n');
    expect(tools).toContain("'tool_call_json': tool_call_json,");
    expect(tools.trimEnd().endsWith('_b4m_call_function(_fn_code, _fn_params_json, _fn_tool_journal_json)')).toBe(true);
    expect(functionCallGluePy(1024, { toolLimit: 0 })).toContain('_B4M_TOOL_LIMIT = 0\n');
  });

  it('refuses a call_tool made before run starts, in the browser and the server glue alike', () => {
    expect(FUNCTION_TOOL_CALL_OUTSIDE_RUN_MESSAGE).not.toContain("'");
    for (const glue of [functionCallGluePy(1024), functionCallGluePy(1024, { toolLimit: 3 })]) {
      expect(glue).toContain(
        "        if not state['in_run']:\n            state['outside_run'] = True\n            raise _B4mToolCallOutsideRun()\n"
      );
      expect(glue).toContain("            tool_state['in_run'] = True\n            value = run(");
      expect(glue).toContain(`        error = '${FUNCTION_TOOL_CALL_OUTSIDE_RUN_MESSAGE}'\n`);
    }
    // The refusal is applied after a pending request is read, so it also clears one.
    const tools = functionCallGluePy(1024, { toolLimit: 3 });
    expect(tools.indexOf("    if tool_state['outside_run']:")).toBeGreaterThan(
      tools.indexOf("    tool_call_json = tool_state['pending']")
    );
    expect(tools).toContain('        tool_call_json = None\n');
  });

  it('refuses a tool limit outside 0 to the per-call cap', () => {
    for (const bad of [-1, 1.5, 9, Number.NaN]) {
      expect(() => functionCallGluePy(1024, { toolLimit: bad })).toThrow(RangeError);
    }
  });
});
