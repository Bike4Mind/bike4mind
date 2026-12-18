import { describe, it, expect } from 'vitest';
import * as common from '@bike4mind/common';
import { isAnalyticsEvent } from './index';

// Exported `...Events` enums that are not analytics events and never reach logEvent.
const NOT_ANALYTICS_FAMILIES = new Set(['SecretAuditEvents']);

// Every analytics event family common exports, by its `...Events` naming convention.
const commonEventFamilies = Object.entries(common).filter(
  (entry): entry is [string, Record<string, string>] =>
    entry[0].endsWith('Events') &&
    !NOT_ANALYTICS_FAMILIES.has(entry[0]) &&
    typeof entry[1] === 'object' &&
    entry[1] !== null &&
    Object.values(entry[1]).every(value => typeof value === 'string')
);

describe('ANALYTICS_EVENTS', () => {
  it('finds the event families common exports', () => {
    expect(commonEventFamilies.map(([name]) => name)).toEqual(
      expect.arrayContaining(['DesktopEvents', 'FirstRunEvents', 'IntegrationsEvents'])
    );
  });

  // logEvent refuses anything outside this registry ("Invalid counter event"). A family left out of
  // it, or one whose member key collides with another family's (the spread that builds it keeps
  // only the last), fails here instead of at runtime.
  it.each(commonEventFamilies)('registers every %s event', (_name, family) => {
    for (const event of Object.values(family)) {
      expect(isAnalyticsEvent(event), event).toBe(true);
    }
  });

  it('refuses a type it does not register', () => {
    expect(isAnalyticsEvent('Not A Type')).toBe(false);
    expect(isAnalyticsEvent(undefined)).toBe(false);
  });
});
