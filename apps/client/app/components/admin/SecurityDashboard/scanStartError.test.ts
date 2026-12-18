import { describe, expect, it } from 'vitest';
import { scanStartErrorText, scanStartFailure } from './scanStartError';

describe('scanStartErrorText', () => {
  it("prefers the server's own message", () => {
    expect(scanStartErrorText({ response: { data: { error: 'Scan already running' } } })).toBe('Scan already running');
    expect(scanStartErrorText({ response: { data: { message: 'Stage is not eligible' } } })).toBe(
      'Stage is not eligible'
    );
  });

  it('puts a cooldown answer into words', () => {
    const cooldown = (hoursRemaining?: number) => ({
      response: { data: { canRun: false, reason: 'cooldown', hoursRemaining } },
    });
    expect(scanStartErrorText(cooldown(21))).toBe('Cooldown active, 21 hours remaining');
    expect(scanStartErrorText(cooldown(1))).toBe('Cooldown active, 1 hour remaining');
    expect(scanStartErrorText(cooldown())).toBe('Cooldown active');
  });

  it('falls back to the transport error, then to an unknown error', () => {
    expect(scanStartErrorText(new Error('Network Error'))).toBe('Network Error');
    expect(scanStartErrorText({ response: { data: { error: '' } } })).toBe('Unknown error');
    expect(scanStartErrorText(undefined)).toBe('Unknown error');
  });
});

describe('scanStartFailure', () => {
  it('names the scan that could not be started', () => {
    expect(scanStartFailure('Website scan', new Error('Network Error'))).toBe(
      'Website scan could not be started: Network Error'
    );
  });
});
