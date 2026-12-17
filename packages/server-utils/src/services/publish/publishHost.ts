/** Deployment domain (e.g. `example.com`, `staging.example.com`); empty when unset. */
export const SERVER_DOMAIN = process.env.SERVER_DOMAIN ?? '';

/**
 * Public app host the published bundles are served from - `app.<SERVER_DOMAIN>`.
 * Empty when SERVER_DOMAIN is unconfigured, which makes the host allowlists in validateBundle.ts
 * (and the viewer host check in viewerSecurity.ts) fail closed rather than trust a brand host.
 *
 * Its own module so the transpiler can be bundled without validateBundle's HTML parser (Desktop).
 */
export const PUBLISH_HOST = SERVER_DOMAIN ? `app.${SERVER_DOMAIN}` : '';
