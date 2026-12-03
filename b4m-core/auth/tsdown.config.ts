import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: [
    'src/index.ts',
    'src/apiKeyService/index.ts',
    'src/mfaService/index.ts',
    'src/mfaService/utils.ts',
    'src/mfaService/status.ts',
    'src/mfaService/totp.ts',
    'src/crypto.ts',
    // Token checks run on every authenticated request; the root also loads the passkey libraries.
    'src/auth/AuthTokenGeneratorService.ts',
  ],
  format: ['esm', 'cjs'],
  dts: true,
  outDir: 'dist',
  clean: false,
});
