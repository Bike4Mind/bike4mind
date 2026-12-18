import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['esm', 'cjs'],
  dts: true,
  outDir: 'dist',
  clean: false,
  // ext-tasks ships ESM only (no `require` export), so the CJS build would fail to load it; bundle it in.
  deps: { alwaysBundle: [/^@modelcontextprotocol\/ext-tasks/] },
});
