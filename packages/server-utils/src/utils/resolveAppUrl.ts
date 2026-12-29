/**
 * This deployment's app origin for links in messages. APP_URL is not set in every runtime, so the chat service
 * and queue Lambdas fall back to SERVER_DOMAIN (DEFAULT_LAMBDA_ENVIRONMENT), which serves the app at
 * app.<SERVER_DOMAIN> (infra/router.ts). Undefined when neither is set.
 */
export function resolveAppUrl(env: Record<string, string | undefined> = process.env): string | undefined {
  const appUrl = env.APP_URL?.trim();
  if (appUrl) return appUrl;
  const domain = env.SERVER_DOMAIN?.trim()
    .replace(/^https?:\/\//, '')
    .replace(/\/+$/, '');
  return domain ? `https://app.${domain}` : undefined;
}
