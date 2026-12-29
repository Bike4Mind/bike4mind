const PLATFORM_NAMES: Readonly<Record<string, string>> = {
  darwin: 'macOS',
  win32: 'Windows',
  linux: 'Linux',
};

/** `process.platform` as people write it. */
export function platformName(platform: string): string {
  return PLATFORM_NAMES[platform] ?? platform;
}
