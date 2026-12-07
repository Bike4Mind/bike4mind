import { FUNCTION_CONTRACT_LIMITS, FUNCTION_MCP_LIMITS } from './functionContract';

/** The Pyodide release both runtimes load: the browser sandbox from its CDN, the server runtime from local disk. */
export const PYODIDE_VERSION = '0.25.1';

/** Every form of the glue's refusal for a result over its cap starts with this. */
export const FUNCTION_RESULT_TOO_LARGE_PREFIX = 'The function returned a result larger than';

const KIB = 1024;
const MIB = 1024 * 1024;

const sizeLabel = (bytes: number): string =>
  bytes % MIB === 0 ? `${bytes / MIB} MB` : bytes % KIB === 0 ? `${bytes / KIB} KB` : `${bytes} bytes`;

export const functionResultTooLargeMessage = (maxResultBytes: number): string =>
  `${FUNCTION_RESULT_TOO_LARGE_PREFIX} ${sizeLabel(maxResultBytes)}.`;

/** The browser's refusal, at `FUNCTION_CONTRACT_LIMITS.maxResultBytes`. */
export const FUNCTION_RESULT_TOO_LARGE_MESSAGE = functionResultTooLargeMessage(FUNCTION_CONTRACT_LIMITS.maxResultBytes);

/** The glue's refusal of a `call_tool` made before `run` starts, as at module level; written into Python source. */
export const FUNCTION_TOOL_CALL_OUTSIDE_RUN_MESSAGE =
  'call_tool was called before run started. Move the call inside run, or into a function that run calls.';

// The flag catches a refusal the function swallowed with a bare except.
const TOOL_OUTSIDE_RUN_CLASS_PY = `import types as _b4m_types

class _B4mToolCallOutsideRun(BaseException):
    pass

`;

const toolOutsideRunPy = (tools: boolean): string => `    if tool_state['outside_run']:
        contract_json = None
        value_json = None
        output_problems = []
        error = '${FUNCTION_TOOL_CALL_OUTSIDE_RUN_MESSAGE}'
        error_class = None
${tools ? '        tool_call_json = None\n' : ''}`;

/**
 * Module `b4m_tools` for one run. Answers replay from the journal (`[{request, answer}]`, both JSON text) in call
 * order; the first request past the journal stops the run, and the dispatcher makes the call on the caller's
 * connection and runs the function again with the answer appended
 * (`packages/server-utils/src/callableFunctions/functionToolRuns.ts`).
 */
const toolHelperPy = (toolLimit: number): string => `${TOOL_OUTSIDE_RUN_CLASS_PY}_B4M_TOOL_LIMIT = ${toolLimit}
_B4M_TOOL_ARGUMENTS_BYTES = ${FUNCTION_MCP_LIMITS.argumentsBytes}

# A BaseException, so an except Exception in the function passes it on.
class _B4mToolCallPending(BaseException):
    pass

def _b4m_install_tools(journal_json):
    journal = json.loads(journal_json) if journal_json else []
    state = {'index': 0, 'pending': None, 'in_run': False, 'outside_run': False}

    def call_tool(server, tool, arguments=None):
        if not state['in_run']:
            state['outside_run'] = True
            raise _B4mToolCallOutsideRun()
        if state['pending'] is not None:
            raise _B4mToolCallPending()
        if arguments is None:
            arguments = {}
        if not isinstance(server, str) or not isinstance(tool, str) or not isinstance(arguments, dict):
            return {'ok': False, 'reason': 'args_invalid'}
        try:
            request = json.dumps({'server': server, 'tool': tool, 'arguments': arguments}, sort_keys=True, allow_nan=False)
        except (TypeError, ValueError):
            return {'ok': False, 'reason': 'args_invalid'}
        if len(request.encode('utf-8')) > _B4M_TOOL_ARGUMENTS_BYTES:
            return {'ok': False, 'reason': 'args_invalid'}
        if _B4M_TOOL_LIMIT == 0:
            return {'ok': False, 'reason': 'undeclared_tool'}
        index = state['index']
        if index >= _B4M_TOOL_LIMIT:
            return {'ok': False, 'reason': 'call_limit'}
        state['index'] = index + 1
        if index < len(journal):
            if journal[index]['request'] != request:
                return {'ok': False, 'reason': 'replay_mismatch'}
            return json.loads(journal[index]['answer'])
        state['pending'] = request
        raise _B4mToolCallPending()

    module = _b4m_types.ModuleType('b4m_tools')
    module.call_tool = call_tool
    sys.modules['b4m_tools'] = module
    return state

`;

// The browser has no connection to call: a stub lets code that imports b4m_tools at module level still load there.
const TOOL_STUB_PY = `${TOOL_OUTSIDE_RUN_CLASS_PY}def _b4m_install_tool_stub():
    state = {'in_run': False, 'outside_run': False}

    def call_tool(server, tool, arguments=None):
        if not state['in_run']:
            state['outside_run'] = True
            raise _B4mToolCallOutsideRun()
        return {'ok': False, 'reason': 'unavailable'}

    module = _b4m_types.ModuleType('b4m_tools')
    module.call_tool = call_tool
    sys.modules['b4m_tools'] = module
    return state

`;

// A pending request wins over whatever `run` did after catching the stop, so only the request leaves the run.
const TOOL_PENDING_PY = `    tool_call_json = tool_state['pending']
    if tool_call_json is not None:
        value_json = None
        output_problems = []
        error = None
        error_class = None
`;

/**
 * The Python that loads function code as module `b4m_function`, reads FUNCTION and, given params, calls
 * `run(**params)`, with the number type refusals and a result cap. It expects the globals `_fn_code` and
 * `_fn_params_json` and evaluates to a dict of strings.
 *
 * With `toolLimit` (the server runtime only) its module `b4m_tools` makes calls, it expects `_fn_tool_journal_json`,
 * and it reports a pending tool request as `tool_call_json`; without it the text is the browser's, whose `b4m_tools`
 * answers every call `unavailable`. Both refuse a call made before `run` starts with
 * `FUNCTION_TOOL_CALL_OUTSIDE_RUN_MESSAGE`, so a module-level call fails the contract read too.
 */
export function functionCallGluePy(maxResultBytes: number, options: { toolLimit?: number } = {}): string {
  // The cap is written into Python source.
  if (!Number.isSafeInteger(maxResultBytes) || maxResultBytes <= 0) {
    throw new RangeError('maxResultBytes must be a positive whole number');
  }
  const { toolLimit } = options;
  if (
    toolLimit !== undefined &&
    (!Number.isSafeInteger(toolLimit) || toolLimit < 0 || toolLimit > FUNCTION_MCP_LIMITS.callsPerCall)
  ) {
    throw new RangeError(`toolLimit must be a whole number from 0 to ${FUNCTION_MCP_LIMITS.callsPerCall}`);
  }
  const tools = toolLimit !== undefined;
  return `
import sys
import json
import inspect
import traceback
from io import StringIO

_MAX_OUTPUT_CHARS = 100000
_MAX_CONTRACT_BYTES = ${FUNCTION_CONTRACT_LIMITS.maxContractBytes}
_MAX_RESULT_BYTES = ${maxResultBytes}
_MAX_PROBLEMS = ${FUNCTION_CONTRACT_LIMITS.maxProblems}

class _FunctionCallError(Exception):
    pass

# JSON turns 3.0 into 3 and True into true, so number types are checked while Python still knows them.
def _output_type_problems(field, value, path, problems):
    if len(problems) > _MAX_PROBLEMS or not isinstance(field, dict):
        return
    kind = field.get('type')
    if kind in ('number', 'integer'):
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            problems.append({'path': path, 'message': 'must be a number'})
        elif kind == 'integer' and not isinstance(value, int):
            problems.append({'path': path, 'message': 'must be a whole number'})
    elif kind == 'array' and isinstance(value, (list, tuple)):
        for index, item in enumerate(value):
            _output_type_problems(field.get('items'), item, path + '.' + str(index) if path else str(index), problems)
    elif kind == 'object' and isinstance(value, dict) and isinstance(field.get('properties'), dict):
        for name, item in value.items():
            if isinstance(name, str) and name in field['properties']:
                _output_type_problems(field['properties'][name], item, path + '.' + name if path else name, problems)

# The class name as traceback prints it, taken from the exception's type so a message cannot change it.
def _error_class(e):
    try:
        kind = type(e)
        name = kind.__qualname__ if kind.__module__ in ('builtins', '__main__') else kind.__module__ + '.' + kind.__qualname__
        return str(name)[:100]
    except Exception:
        return 'Exception'

${tools ? toolHelperPy(toolLimit) : TOOL_STUB_PY}def _b4m_call_function(code, params_json${tools ? ', tool_journal_json' : ''}):
    stdout = StringIO()
    stderr = StringIO()
    original_stdout = sys.stdout
    original_stderr = sys.stderr
    sys.stdout = stdout
    sys.stderr = stderr
    contract_json = None
    value_json = None
    output_problems = []
    error = None
    error_class = None
    tool_state = ${tools ? '_b4m_install_tools(tool_journal_json)' : '_b4m_install_tool_stub()'}
    try:
        namespace = {'__name__': 'b4m_function'}
        exec(compile(code, 'function.py', 'exec'), namespace)
        contract = namespace.get('FUNCTION')
        if contract is None:
            raise _FunctionCallError('FUNCTION is not defined')
        try:
            contract_text = json.dumps(contract, allow_nan=False)
        except (TypeError, ValueError) as e:
            raise _FunctionCallError('FUNCTION is not valid JSON: ' + str(e))
        if len(contract_text) > _MAX_CONTRACT_BYTES:
            raise _FunctionCallError('The function contract is larger than ${sizeLabel(FUNCTION_CONTRACT_LIMITS.maxContractBytes)}.')
        contract_json = contract_text
        if params_json is not None:
            run = namespace.get('run')
            if not callable(run):
                raise _FunctionCallError('run is not defined as a function')
            if inspect.iscoroutinefunction(run):
                raise _FunctionCallError('run must be defined with def, not async def')
            tool_state['in_run'] = True
            value = run(**json.loads(params_json))
            if not isinstance(value, dict):
                raise _FunctionCallError('run must return a dict')
            try:
                value_text = json.dumps(value, allow_nan=False)
            except (TypeError, ValueError) as e:
                raise _FunctionCallError('run returned a value that is not valid JSON: ' + str(e))
            if len(value_text) > _MAX_RESULT_BYTES:
                raise _FunctionCallError('${functionResultTooLargeMessage(maxResultBytes)}')
            value_json = value_text
            _output_type_problems(contract.get('outputs'), value, '', output_problems)
${tools ? '    except _B4mToolCallPending:\n        pass\n' : ''}    except _FunctionCallError as e:
        error = str(e)
    except BaseException as e:
        error = traceback.format_exc()
        error_class = _error_class(e)
    finally:
        sys.stdout = original_stdout
        sys.stderr = original_stderr
${tools ? TOOL_PENDING_PY : ''}${toolOutsideRunPy(tools)}    return {
        'contract_json': contract_json,
        'value_json': value_json,
        'output_problems_json': json.dumps(output_problems) if output_problems else None,
        'stdout': stdout.getvalue()[:_MAX_OUTPUT_CHARS],
        'stderr': stderr.getvalue()[:_MAX_OUTPUT_CHARS],
        'error': None if error is None else error[:_MAX_OUTPUT_CHARS],
        'error_class': error_class,
${tools ? "        'tool_call_json': tool_call_json,\n" : ''}    }

_b4m_call_function(_fn_code, _fn_params_json${tools ? ', _fn_tool_journal_json' : ''})
`;
}

/**
 * The glue at the browser's cap. The browser worker cannot import this (it is serialized with
 * `Function.prototype.toString()`), so `sandboxWorkerBody.test.ts` checks that its copy is this text.
 */
export const FUNCTION_CALL_GLUE_PY = functionCallGluePy(FUNCTION_CONTRACT_LIMITS.maxResultBytes);
