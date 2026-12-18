import type { ApiKeyExposureCeiling } from '@bike4mind/common';

/** Labels for an exposure ceiling, shared by the MCP key form, the connector consent screen and Connected apps. */
export const EXPOSURE_CEILING_OPTIONS: readonly { value: ApiKeyExposureCeiling; label: string }[] = [
  { value: 'private', label: 'Private (only you)' },
  { value: 'organization', label: 'Organization' },
  { value: 'public', label: 'Public' },
];

export const exposureCeilingLabel = (value: ApiKeyExposureCeiling): string =>
  EXPOSURE_CEILING_OPTIONS.find(option => option.value === value)?.label ?? value;
