import { config } from 'zod';

// Imported first by SpaApp so it is set before any schema is built (SpaApp.test.ts pins the order).
// Zod otherwise probes for eval with `new Function`, which the page's CSP blocks, raising a
// violation event and console error even though Zod catches it. The probe's answer is already "no"
// under that CSP, so this changes no parsing.
config({ jitless: true });
