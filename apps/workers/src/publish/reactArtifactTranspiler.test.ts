import { describe, expect, it } from 'vitest';
import { handler } from './reactArtifactTranspiler';

describe('reactArtifactTranspiler handler', () => {
  it('transpiles a React artifact into an inert bundle', async () => {
    const result = await handler({
      source: 'export default function App() { return <div>Hello</div>; }',
      title: 'Hello',
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.indexHtml).toContain('React.createElement');
      expect(result.indexHtml).not.toContain('<div>Hello</div>');
    }
  });

  it('returns a rejectable input as a typed value', async () => {
    await expect(
      handler({ source: "import * as THREE from 'three';\nexport default function App() { return null; }", title: 'T' })
    ).resolves.toEqual({ ok: false, error: { kind: 'unsupported_dependency', dependency: 'three' } });
    await expect(handler({ source: 'const x = 1;', title: 'T' })).resolves.toMatchObject({
      ok: false,
      error: { kind: 'transpile' },
    });
  });

  it.each([null, {}, { source: 'x' }, { source: 'x', title: 'T', files: { a: 1 } }])(
    'rejects the malformed payload %j',
    async event => {
      await expect(handler(event)).rejects.toThrow('Invalid React artifact transpile payload');
    }
  );
});
