import { describe, expect, it } from 'vitest';
import { APPROVAL_REASON_CODES } from './approvalReasons';
import { autoHoldsAsCritical, CRITICALITY, isCriticalCode, systemChangeStops } from './criticalAsks';
import { isFloorCode } from './hardFloor';

describe('the critical table', () => {
  it('names every reason code', () => {
    expect(Object.keys(CRITICALITY).sort()).toEqual([...APPROVAL_REASON_CODES].sort());
  });

  it.each(APPROVAL_REASON_CODES.filter(isFloorCode))('holds the hard-floor code %s', code => {
    expect(isCriticalCode(code)).toBe(true);
  });

  it.each([
    'unfollowable',
    'git-signing',
    'git-unlisted',
    'outbound-write',
    'sandbox-escape',
    'discards-changes',
  ] as const)('lets %s run', code => {
    expect(isCriticalCode(code)).toBe(false);
  });
});

describe('autoHoldsAsCritical', () => {
  it('holds a critical code that stops auto', () => {
    expect(autoHoldsAsCritical({ reasonCodes: ['force-push'], stopCodes: { auto: ['force-push'], full: [] } })).toBe(
      true
    );
  });

  it('does not hold a critical code that is only context', () => {
    expect(autoHoldsAsCritical({ reasonCodes: ['protected-location'], stopCodes: { auto: [], full: [] } })).toBe(false);
  });

  it('does not hold non-critical codes', () => {
    expect(autoHoldsAsCritical({ reasonCodes: ['unfollowable', 'git-signing'], askInFull: true })).toBe(false);
  });

  it('holds a tool that asks in every mode and names no reason', () => {
    expect(autoHoldsAsCritical({ askInFull: true })).toBe(true);
  });

  it('does not hold a tool that only asks in auto', () => {
    expect(autoHoldsAsCritical({})).toBe(false);
  });
});

describe('systemChangeStops', () => {
  it.each([
    'security add-generic-password -a me -s svc -w x',
    'security delete-internet-password -s example.com',
    'defaults write NSGlobalDomain AppleShowAllExtensions -bool true',
    'defaults write com.apple.dock autohide -bool true',
    'launchctl unload ~/Library/LaunchAgents/x.plist',
    'scutil --set HostName box',
    'networksetup -setdnsservers Wi-Fi 1.1.1.1',
    'pmset sleepnow',
  ])('holds %s', command => {
    expect(systemChangeStops(command).map(([code]) => code)).toEqual(['system-change']);
  });

  it.each([
    'git status',
    'defaults read com.apple.dock',
    'security find-identity -v',
    'defaults write com.example.myapp key -string value',
    'pnpm install',
  ])('leaves %s alone', command => {
    expect(systemChangeStops(command)).toEqual([]);
  });

  it('holds nothing for a call that is not a shell command', () => {
    expect(systemChangeStops(undefined)).toEqual([]);
  });
});
