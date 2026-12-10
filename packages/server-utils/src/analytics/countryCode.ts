/** Pure so the users filter schema can share it without pulling in the database package. */
export const COUNTRY_CODE = /^[A-Z]{2}$/;
/** CloudFront sends XX when it cannot place a viewer; ZZ is the user-assigned "unknown" code. */
export const NOT_A_COUNTRY: readonly string[] = ['XX', 'ZZ'];

export const isCountryCode = (value: string): boolean => COUNTRY_CODE.test(value) && !NOT_A_COUNTRY.includes(value);
