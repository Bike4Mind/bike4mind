import { ChartParseError, parseChartJSON } from '@bike4mind/server-utils/app/utils/chartJsonParser';
import {
  assembleReactBundleHtml,
  buildReactArtifactBundle,
  UnsupportedReactDependencyError,
} from '@bike4mind/server-utils/services/publish/transpileReactArtifact';
import type { ArtifactCompileRequest, ArtifactCompileResult } from '@shared/artifactCompile';
import { TAILWIND_SCRIPT_PATH } from './artifactLibs';
import chartFrameSource from './chartFrame.js?raw';
import chartPaletteSource from './chartPalette.js?raw';
import frameHostSource from './frameHost.js?raw';

const HOST_SCRIPT = `<script>${frameHostSource}</script>`;

// Tailwind is configured as the web app's React preview configures it.
const REACT_HEAD = `${HOST_SCRIPT}
<script src="${TAILWIND_SCRIPT_PATH}"></script>
<script>if (window.tailwind) tailwind.config = { darkMode: 'class' };</script>`;

const CHART_HEAD = `${HOST_SCRIPT}
<script>${chartPaletteSource}</script>`;

/**
 * Turn a React or recharts artifact into the one HTML document its sandboxed frame shows.
 *
 * React goes through the publish path's bundler, so a component that renders here also publishes.
 * A chart is a fixed program of this app's with the parsed config beside it as data. Neither output
 * evaluates strings, which is what lets the frame's policy leave `'unsafe-eval'` out.
 */
export async function compileArtifact({ type, content }: ArtifactCompileRequest): Promise<ArtifactCompileResult> {
  return type === 'recharts' ? compileChart(content) : compileReact(content);
}

async function compileReact(source: string): Promise<ArtifactCompileResult> {
  try {
    const { indexHtml } = await buildReactArtifactBundle({ source, title: 'React artifact', hostHead: REACT_HEAD });
    return { ok: true, html: indexHtml };
  } catch (error) {
    if (error instanceof UnsupportedReactDependencyError) {
      return { ok: false, kind: 'import', message: error.message, module: error.dependency };
    }
    return { ok: false, kind: 'compile', message: compilerMessage(error) };
  }
}

/** What the compiler said, without the bundler's prefix, its made-up file name or the code frame under it. */
function compilerMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/^JSX transform failed: (\/?component\.tsx: )?/, '').split('\n', 1)[0];
}

function compileChart(content: string): ArtifactCompileResult {
  try {
    const config = JSON.stringify(parseChartJSON(content));
    return {
      ok: true,
      html: assembleReactBundleHtml({
        title: 'Chart',
        transpiledCode: `const CHART_CONFIG = JSON.parse(${scriptString(config)});\n${chartFrameSource}`,
        dependencies: ['recharts'],
        hostHead: CHART_HEAD,
      }),
    };
  } catch (error) {
    return { ok: false, kind: 'chart', message: chartReason(error, content) };
  }
}

/** A string literal that cannot end the inline script it sits in, whatever markup it holds. */
function scriptString(text: string): string {
  return JSON.stringify(text).replace(/</g, '\\u003c');
}

function chartReason(error: unknown, content: string): string {
  if (!(error instanceof ChartParseError)) return error instanceof Error ? error.message : String(error);
  if (error.type === 'EMPTY_INPUT') return 'The chart config is empty';
  const issue = error.zodErrors?.issues[0];
  if (!issue) return 'The chart config is not valid JSON';
  const field = issue.path.join('.');
  // A config that is not an object at all fails at the root, with no path. A missing chartType reads
  // as a wrong one to the schema, so the text is what tells the two apart.
  const missing = !field || (field === 'data' && issue.code === 'invalid_type') || !content.includes('chartType');
  if (missing) return 'Missing chartType or data';
  return `${field}: ${issue.message}`;
}
