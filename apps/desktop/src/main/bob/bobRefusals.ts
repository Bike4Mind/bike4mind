const ACCOUNT_CHANGING_PATH =
  /(^|\/)(delete|destroy|remove|deactivate|unsubscribe|cancel|checkout|purchase|buy|pay|payments?|subscribe|upgrade)([-_/.]|$)/i;

export const isAccountChangingPath = (pathname: string): boolean => ACCOUNT_CHANGING_PATH.test(pathname);
