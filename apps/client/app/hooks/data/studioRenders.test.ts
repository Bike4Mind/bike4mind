import { AxiosError } from 'axios';
import i18n from 'i18next';
import { describe, expect, it, vi } from 'vitest';
import { renderErrorMessage } from './studioRenders';

const refusal = (status: number, data: unknown) =>
  Object.assign(new AxiosError('Request failed'), { response: { status, data } });

describe('renderErrorMessage', () => {
  it('uses the daily limit text for a daily cap', () => {
    vi.spyOn(i18n, 't').mockReturnValueOnce('daily limit text');
    expect(renderErrorMessage(refusal(429, { error: 'limit', errorCode: 'daily_free_limit_reached' }))).toBe(
      'daily limit text'
    );
  });

  it('shows the server message for any other refusal', () => {
    expect(renderErrorMessage(refusal(400, { message: 'Bad output' }))).toBe('Bad output');
  });
});
