/**
 * Key prefix for images uploaded for marketing email templates (pages/api/admin/email/assets.ts).
 * Served by the `email-assets` CDN route in infra/buckets.ts and resolveProxyTarget in appFileProxy.ts.
 * Sent mail keeps referencing these, so no lifecycle rule may expire them.
 */
export const EMAIL_ASSETS_PREFIX = 'email-assets/';
