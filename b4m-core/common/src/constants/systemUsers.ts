/** RFC 6761 reserved `.invalid` TLD - physically unroutable, safe to use as a non-deliverable system address. */
export const OVERWATCH_SYSTEM_USER_EMAIL = 'overwatch-system@system.bike4mind.invalid';

export const PLATFORM_LAKES_SYSTEM_USER_EMAIL = 'platform-lakes-system@system.bike4mind.invalid';

/**
 * Fixed so the pure owner resolver can pick the principal's grant out of a lake's grants without a
 * user lookup. Written with this `_id` on first creation, never regenerated.
 */
export const PLATFORM_LAKES_SYSTEM_USER_ID = '6a1a7e0000000000000a1a7e';
