import { UNKNOWN_COUNTRY } from '@client/app/utils/analyticsByCountry';

let regionNames: Intl.DisplayNames | null | undefined;

/** English country name for an ISO alpha-2 code ("JP" -> "Japan"); the code itself when it has none. */
export function countryName(code: string): string {
  if (code === UNKNOWN_COUNTRY) return 'Unknown';
  if (regionNames === undefined) {
    try {
      regionNames = new Intl.DisplayNames(['en'], { type: 'region' });
    } catch {
      regionNames = null;
    }
  }
  try {
    return regionNames?.of(code) ?? code;
  } catch {
    return code;
  }
}

/** Signed change for a delta column: "+12", "-4", "0"; null (no comparison) is a dash. */
export function formatSignedCount(value: number | null): string {
  if (value === null) return '-';
  const magnitude = Math.abs(value).toLocaleString('en-US');
  if (value > 0) return `+${magnitude}`;
  return value < 0 ? `-${magnitude}` : '0';
}
