import { config } from 'zod';

// Imported first by SpaApp so it runs before any schema parses. Zod otherwise probes for eval with
// `new Function`, which the page's CSP blocks and reports even though Zod catches the error; the
// probe's answer is already "no" under that CSP, so this changes no parsing.
config({ jitless: true });
